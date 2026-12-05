import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate, ValidationError } from 'class-validator';
import crypto from 'crypto';
import { isValidObjectId } from 'mongoose';
import { AgentType } from '../../common/enums/agent-type.enum';
import { assertValidTimezone } from '../../common/helpers/timezone.helper';
import {
  aiActionSourceKey,
  createEmptyAiActionSourceSummary,
  type AiActionSourceSummary,
} from '../../common/helpers/ai-action-source.helper';
import { TranscriptInsightCategory } from '../../database/schemas/ai-source-analysis.schema';
import {
  AiActionProposal,
  AiActionProposalStatus,
  AiActionTargetType,
  AiActionType,
  AiProposalSource,
  AiProposalSourceType,
} from '../../database/schemas/ai-action-proposal.schema';
import { RequestUser } from '../../common/types/request-context.type';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { PlatformMeetingsService } from '../meeting-bots/platform-meetings.service';
import { TasksService } from '../tasks/tasks.service';
import { UsersService } from '../users/users.service';
import { OrganizationsService } from '../organizations/organizations.service';
import { AiActionsRepository } from './ai-actions.repository';
import {
  AiContactUpdateActionPayloadDto,
  AiMeetingActionPayloadDto,
  AiSupportTicketActionPayloadDto,
  AiTaskActionPayloadDto,
} from './dto/create-ai-action-proposal.dto';
import { ListAiActionProposalsQueryDto } from './dto/list-ai-action-proposals-query.dto';
import { GetActionCenterQueryDto } from './dto/get-action-center-query.dto';
import { UpdateAiActionProposalDto } from './dto/update-ai-action-proposal.dto';
import {
  AiAnalysisAction,
  AiClarificationQuestionInput,
  AiAnalysisSummary,
  AiAnalysisResult,
} from './dto/ai-analysis-result.dto';
import { SourceAnalysesRepository } from '../source-analyses/source-analyses.repository';
import { MeetingAnalysisInsightsService } from '../source-analyses/meeting-analysis-insights.service';
import { CrmRecordMutationsService } from '../crm/crm-record-mutations.service';
import { UpdateCrmRecordActionDto } from '../crm/dto/update-crm-record-action.dto';
import { ContactsService } from '../contacts/contacts.service';
import { ContactNotesService } from '../contacts/contact-notes.service';
import { CustomerNoteSource } from '../../common/enums/customer-note-source.enum';
import { SupportTicketsService } from '../support-tickets/support-tickets.service';
import { aiAnalysisSummaryText } from '../../common/helpers/ai-analysis-summary.helper';

type StoredProposal = AiActionProposal & {
  _id: unknown;
  proposalHash?: string;
  createdAt?: Date;
  updatedAt?: Date;
};

type IngestAnalysisOptions = {
  conversationId?: string;
  effectiveTimezone?: string;
  expectedRequestId?: string;
};

type IngestChatDraftInput = {
  conversationId: string;
  draftId: string;
  sourceMessageId: string;
  actionType: AiActionType;
  proposedByAgent: { id: string; name: string; type: AgentType };
  payload: Record<string, unknown>;
  clarificationQuestions?: AiClarificationQuestionInput[];
  evidenceText: string;
  effectiveTimezone: string;
};

type AiActionSummaryCountKey = Exclude<
  keyof AiActionSourceSummary,
  'hasUserActionRequired'
>;

@Injectable()
export class AiActionsService {
  constructor(
    private readonly repository: AiActionsRepository,
    private readonly tasks: TasksService,
    private readonly meetings: PlatformMeetingsService,
    private readonly users: UsersService,
    private readonly organizations: OrganizationsService,
    private readonly auditLogs: AuditLogsService,
    private readonly sourceAnalyses: SourceAnalysesRepository,
    private readonly meetingInsights: MeetingAnalysisInsightsService,
    private readonly crmMutations: CrmRecordMutationsService,
    private readonly contacts: ContactsService,
    private readonly contactNotes: ContactNotesService,
    private readonly supportTickets: SupportTicketsService,
  ) {}

  /**
   * Persists the JSON returned by the AI service. This is intentionally an
   * internal method: the AI service has no Main Backend write endpoint.
   */
  async ingestAnalysis(
    organizationId: string,
    source: { type: AiActionProposal['source']['type']; id: string },
    result: AiAnalysisResult,
    options: IngestAnalysisOptions = {},
  ) {
    const organization = await this.organizations.findCurrent(organizationId);
    const requestId = this.validateAnalysisIdentity(
      source,
      result,
      options.expectedRequestId,
    );
    const actions = this.normalizeActions(result.actions);
    const analysis = this.normalizeAnalysis(result.analysis, actions);
    const proposalAnalysis = this.proposalAnalysis(analysis);
    const items = await Promise.all(
      actions.map((action) =>
        this.storeAnalysisAction(
          organizationId,
          source,
          requestId,
          action,
          proposalAnalysis,
          options.conversationId,
          options.effectiveTimezone || organization.timezone,
          aiAnalysisSummaryText(analysis.summary),
        ),
      ),
    );
    await this.sourceAnalyses.upsert(
      organizationId,
      requestId,
      source,
      analysis as unknown as Record<string, unknown>,
    );
    await this.meetingInsights.persist(organizationId, source, analysis);
    return items;
  }

  /**
   * Upserts one stable interactive-chat draft while preserving the existing
   * proposal approval and execution lifecycle.
   */
  async ingestChatDraft(organizationId: string, input: IngestChatDraftInput) {
    const draftId = this.boundedIdentifier(input.draftId, 'chat draft id', 200);
    const conversationId = this.boundedIdentifier(
      input.conversationId,
      'conversation id',
      100,
    );
    const existing = await this.repository.findChatDraft(
      organizationId,
      conversationId,
      draftId,
    );
    const returnedAgent = this.normalizeAgent(input.proposedByAgent);
    // The organizer may switch the selected chat agent between turns. The
    // response validator has already tied this identity to that selection;
    // resolve it again against the active catalog before persisting it.
    const proposedByAgent = await this.resolveActiveAgent(returnedAgent.id);
    if (existing && existing.actionType !== input.actionType) {
      throw new BadRequestException(
        'AI cannot change a chat draft action type',
      );
    }
    const questions = this.normalizedQuestions(input.clarificationQuestions);
    const timezoneAwarePayload = this.withEffectiveTimezone(
      input.actionType,
      input.payload,
      input.effectiveTimezone,
    );
    const payload = questions.length
      ? timezoneAwarePayload
      : await this.validateChatPayload(
          input.actionType,
          timezoneAwarePayload,
          input.effectiveTimezone,
          organizationId,
        );
    const status = questions.length
      ? AiActionProposalStatus.NEEDS_CLARIFICATION
      : AiActionProposalStatus.PENDING;
    const requestId = `chat-${conversationId}`;
    const proposalId = `chat:${conversationId}:${draftId}`;
    const normalized = {
      organizationId,
      schemaVersion: '1.0',
      proposalId,
      requestId,
      conversationId,
      chatDraftId: draftId,
      actionType: input.actionType,
      proposedByAgent,
      source: {
        type: AiProposalSourceType.USER_MESSAGE,
        id: input.sourceMessageId,
      },
      payload,
      confidence: 1,
      evidence: [{ text: input.evidenceText.slice(0, 5_000) }],
      clarificationQuestions: questions,
      clarificationAnswers: {},
      status,
    };
    const proposalHash = this.hash(this.stableStringify(normalized));
    if (existing?.proposalHash === proposalHash) {
      return {
        ...this.toResponse(existing as StoredProposal),
        duplicate: true,
      };
    }
    if (existing) {
      const updated = await this.repository.updateChatDraft(
        organizationId,
        conversationId,
        draftId,
        { ...normalized, proposalHash },
      );
      if (!updated) {
        throw new ConflictException(
          'The chat draft can no longer be updated in its current state',
        );
      }
      return {
        ...this.toResponse(updated as StoredProposal),
        duplicate: false,
      };
    }
    try {
      const created = await this.repository.create({
        ...normalized,
        proposalHash,
        revision: 1,
      });
      return {
        ...this.toResponse(created as StoredProposal),
        duplicate: false,
      };
    } catch (error) {
      if (!this.isDuplicateKey(error)) throw error;
      const raced = await this.repository.findChatDraft(
        organizationId,
        conversationId,
        draftId,
      );
      if (!raced || raced.proposalHash !== proposalHash) throw error;
      return { ...this.toResponse(raced as StoredProposal), duplicate: true };
    }
  }

  async answerClarification(
    organizationId: string,
    id: string,
    questionId: string,
    answer: string,
  ) {
    const proposal = await this.getStored(organizationId, id);
    this.assertClarificationQuestion(proposal, questionId);
    const updated = await this.repository.startClarificationRefinement(
      organizationId,
      id,
      { ...proposal.clarificationAnswers, [questionId]: answer },
    );
    if (!updated) {
      throw new ConflictException(
        'The clarification response could not be saved',
      );
    }
    return this.toResponse(updated as StoredProposal);
  }

  async validateClarificationAnswer(
    organizationId: string,
    id: string,
    questionId: string,
  ) {
    const proposal = await this.getStored(organizationId, id);
    this.assertClarificationQuestion(proposal, questionId);
    return { revision: proposal.revision };
  }

  async restoreClarificationAfterRefinementFailure(
    organizationId: string,
    id: string,
    expectedUpdatedAt?: Date,
  ) {
    const restored =
      await this.repository.restoreClarificationAfterRefinementFailure(
        organizationId,
        id,
        expectedUpdatedAt,
      );
    return restored ? this.toResponse(restored as StoredProposal) : undefined;
  }

  findStaleClarificationRefinements(updatedBefore: Date) {
    return this.repository.findStaleClarificationRefinements(updatedBefore);
  }

  async applyClarificationResult(
    organizationId: string,
    id: string,
    action: AiAnalysisAction,
  ) {
    const proposal = await this.getStored(organizationId, id);
    if (proposal.status !== AiActionProposalStatus.ANALYZING) {
      throw new ConflictException(
        'The proposal is not awaiting an AI response',
      );
    }
    if (action.actionType !== proposal.actionType) {
      throw new BadRequestException('AI cannot change a proposal action type');
    }
    const actionId = this.normalizeActionId(action.actionId);
    if (proposal.proposalId !== `${proposal.requestId}:${actionId}`) {
      throw new BadRequestException(
        'AI cannot change a proposal action identifier during refinement',
      );
    }
    const organization = await this.organizations.findCurrent(organizationId);
    const proposalTimezone =
      typeof proposal.payload?.timezone === 'string'
        ? proposal.payload.timezone
        : undefined;
    return this.updateAnalysisAction(
      proposal,
      { ...action, actionId },
      proposalTimezone || organization.timezone,
    );
  }

  async list(organizationId: string, query: ListAiActionProposalsQueryDto) {
    const result = await this.repository.list(
      organizationId,
      query.page,
      query.limit,
      {
        status: query.status,
        actionType: query.actionType,
        proposedByAgentId: query.proposedByAgentId?.trim(),
        sourceId: query.sourceId,
        sourceType: query.sourceType,
      },
    );
    return {
      ...result,
      items: result.items.map((item) =>
        this.toResponse(item as StoredProposal),
      ),
    };
  }

  async getActionCenter(
    organizationId: string,
    sourceId: string,
    query: GetActionCenterQueryDto,
  ) {
    const result = await this.repository.getActionCenter(
      organizationId,
      sourceId,
      query,
    );
    return {
      sourceId,
      sourceType: query.sourceType,
      status: query.status ?? 'ALL',
      limits: {
        priorityTasks: query.taskLimit,
        meetingSchedules: query.meetingLimit,
      },
      totals: result.totals,
      priorityTasks: result.priorityTasks.map((proposal) =>
        this.toActionCenterTask(proposal as StoredProposal),
      ),
      meetingSchedules: result.meetingSchedules.map((proposal) =>
        this.toActionCenterMeeting(proposal as StoredProposal),
      ),
    };
  }

  async summarizeSources(organizationId: string, sources: AiProposalSource[]) {
    const uniqueSources = [
      ...new Map(
        sources.map((source) => [aiActionSourceKey(source), source]),
      ).values(),
    ];
    const rows = await this.repository.summarizeSources(
      organizationId,
      uniqueSources,
    );
    const summaries = new Map(
      uniqueSources.map((source) => [
        aiActionSourceKey(source),
        createEmptyAiActionSourceSummary(),
      ]),
    );
    for (const row of rows) {
      const summary = summaries.get(
        aiActionSourceKey({
          type: row._id.sourceType,
          id: row._id.sourceId,
        }),
      );
      if (!summary) continue;
      summary.total += row.count;
      if (row._id.actionType === AiActionType.CREATE_TASK) {
        summary.tasks += row.count;
      } else if (row._id.actionType === AiActionType.SCHEDULE_MEETING) {
        summary.meetings += row.count;
      } else if (
        row._id.actionType === AiActionType.UPDATE_CRM_RECORD ||
        row._id.actionType === AiActionType.UPDATE_CONTACT
      ) {
        summary.crmUpdates += row.count;
      } else if (row._id.actionType === AiActionType.CREATE_SUPPORT_TICKET) {
        summary.supportTickets += row.count;
      }
      const statusKey = this.actionSummaryStatusKey(row._id.status);
      summary[statusKey] += row.count;
    }
    for (const summary of summaries.values()) {
      summary.hasUserActionRequired =
        summary.needsClarification > 0 ||
        summary.pending > 0 ||
        summary.failed > 0;
    }
    return summaries;
  }

  async get(organizationId: string, id: string) {
    const proposal = await this.getStored(organizationId, id);
    return this.toResponse(proposal);
  }

  async updatePending(
    organizationId: string,
    actor: RequestUser,
    id: string,
    input: UpdateAiActionProposalDto,
  ) {
    const proposal = await this.getStored(organizationId, id);
    if (proposal.status !== AiActionProposalStatus.PENDING) {
      throw new ConflictException(
        `Only a PENDING proposal can be edited; current status is ${proposal.status}`,
      );
    }

    const expectedRevision = input.expectedRevision ?? proposal.revision;
    if (
      typeof expectedRevision !== 'number' ||
      !Number.isFinite(expectedRevision)
    ) {
      throw new BadRequestException('expectedRevision must be a finite number');
    }

    if (proposal.revision !== expectedRevision) {
      throw new ConflictException(
        `Proposal revision conflict; current revision is ${proposal.revision}`,
      );
    }
    if (!Object.keys(input.payload).length) {
      throw new BadRequestException('No proposal changes were provided');
    }

    const mergedPayload = { ...proposal.payload, ...input.payload };
    const organization = await this.organizations.findCurrent(organizationId);
    const validated = await this.validatePayload(
      proposal.actionType,
      mergedPayload,
      organization.timezone,
      organizationId,
    );
    if (proposal.actionType === AiActionType.CREATE_TASK) {
      await this.assertValidAssignee(
        organizationId,
        (validated as AiTaskActionPayloadDto).assignedToUserId,
      );
    }
    const payload = { ...validated } as Record<string, unknown>;
    if (
      this.stableStringify(payload) === this.stableStringify(proposal.payload)
    ) {
      throw new BadRequestException('No proposal changes were provided');
    }

    const updated = await this.repository.updatePendingPayload(
      organizationId,
      id,
      expectedRevision,
      payload,
      this.reviewer(actor),
    );
    if (!updated) {
      const current = await this.getStored(organizationId, id);
      if (current.status !== AiActionProposalStatus.PENDING) {
        throw new ConflictException(
          `Only a PENDING proposal can be edited; current status is ${current.status}`,
        );
      }
      throw new ConflictException(
        `Proposal revision conflict; current revision is ${current.revision}`,
      );
    }

    await this.auditLogs
      .create({
        organizationId,
        userId: actor.id,
        action: 'AI_ACTION_PROPOSAL_EDITED',
        resourceType: 'AiActionProposal',
        resourceId: id,
        metadata: {
          actionType: proposal.actionType,
          previousRevision: proposal.revision,
          revision: expectedRevision + 1,
          changedFields: Object.keys(input.payload).sort(),
        },
      })
      .catch(() => undefined);

    return this.toResponse(updated as StoredProposal);
  }

  async approve(organizationId: string, actor: RequestUser, id: string) {
    this.assertObjectId(id);
    const beforeApproval = await this.getStored(organizationId, id);
    if (beforeApproval.status === AiActionProposalStatus.EXECUTED) {
      return { ...this.toResponse(beforeApproval), duplicate: true };
    }
    if (
      beforeApproval.status === AiActionProposalStatus.PENDING ||
      beforeApproval.status === AiActionProposalStatus.APPROVED
    ) {
      try {
        await this.assertExecutionPreconditions(beforeApproval);
      } catch (error) {
        if (beforeApproval.status === AiActionProposalStatus.APPROVED) {
          await this.repository.rollbackExecutionToPending(
            organizationId,
            id,
            this.errorMessage(error),
            AiActionProposalStatus.APPROVED,
          );
        }
        throw error;
      }
    }
    const reviewer = this.reviewer(actor);
    const approvedNow = await this.repository.approvePending(
      organizationId,
      id,
      reviewer,
    );
    const newlyApproved = Boolean(approvedNow);
    let approved: StoredProposal;
    if (approvedNow) {
      approved = approvedNow as StoredProposal;
    } else {
      const current = await this.getStored(organizationId, id);
      if (current.status === AiActionProposalStatus.EXECUTED) {
        return { ...this.toResponse(current), duplicate: true };
      }
      if (current.status !== AiActionProposalStatus.APPROVED) {
        throw new ConflictException(
          `Only a PENDING proposal can be approved; current status is ${current.status}`,
        );
      }
      approved = current;
    }

    if (newlyApproved) {
      await this.auditLogs
        .create({
          organizationId,
          userId: actor.id,
          action: 'AI_ACTION_PROPOSAL_APPROVED',
          resourceType: 'AiActionProposal',
          resourceId: id,
          metadata: { actionType: approved.actionType },
        })
        .catch(() => undefined);
    }
    const claimed = await this.repository.claimApprovedForExecution(
      organizationId,
      id,
    );
    if (!claimed) {
      const current = await this.getStored(organizationId, id);
      if (current.status === AiActionProposalStatus.EXECUTED) {
        return { ...this.toResponse(current), duplicate: true };
      }
      throw new ConflictException(
        `The approved proposal cannot be executed while its status is ${current.status}`,
      );
    }
    return this.execute(
      claimed as StoredProposal,
      claimed.approvedByUserId as string,
    );
  }

  async retry(organizationId: string, actor: RequestUser, id: string) {
    this.assertObjectId(id);
    const claimed = await this.repository.claimFailedForRetry(
      organizationId,
      id,
    );
    if (!claimed) {
      const current = await this.getStored(organizationId, id);
      throw new ConflictException(
        `Only an approved FAILED proposal can be retried; current status is ${current.status}`,
      );
    }
    await this.auditLogs
      .create({
        organizationId,
        userId: actor.id,
        action: 'AI_ACTION_PROPOSAL_RETRY_STARTED',
        resourceType: 'AiActionProposal',
        resourceId: id,
        metadata: { actionType: claimed.actionType },
      })
      .catch(() => undefined);
    return this.execute(
      claimed as StoredProposal,
      claimed.approvedByUserId as string,
    );
  }

  async reject(
    organizationId: string,
    actor: RequestUser,
    id: string,
    reason: string,
  ) {
    this.assertObjectId(id);
    const rejected = await this.repository.rejectPending(
      organizationId,
      id,
      this.reviewer(actor),
      reason,
    );
    if (!rejected) {
      const current = await this.getStored(organizationId, id);
      throw new ConflictException(
        `Only a PENDING proposal can be rejected; current status is ${current.status}`,
      );
    }
    await this.auditLogs
      .create({
        organizationId,
        userId: actor.id,
        action: 'AI_ACTION_PROPOSAL_REJECTED',
        resourceType: 'AiActionProposal',
        resourceId: id,
        metadata: { actionType: rejected.actionType, reason },
      })
      .catch(() => undefined);
    return this.toResponse(rejected as StoredProposal);
  }

  private async execute(proposal: StoredProposal, creatorUserId: string) {
    const proposalId = String(proposal._id);
    try {
      const payload = await this.validatePayload(
        proposal.actionType,
        proposal.payload,
        undefined,
        proposal.organizationId,
      );
      let target: { type: AiActionTargetType; id: string };
      if (proposal.actionType === AiActionType.CREATE_TASK) {
        const taskPayload = this.withCustomerContact(
          payload as AiTaskActionPayloadDto,
        );
        await this.assertValidAssignee(
          proposal.organizationId,
          taskPayload.assignedToUserId,
        );
        const task = await this.tasks.createFromAiProposal(
          proposal.organizationId,
          creatorUserId,
          taskPayload,
          {
            aiActionProposalId: proposalId,
            proposedByAgent: proposal.proposedByAgent,
          },
        );
        target = { type: AiActionTargetType.TASK, id: task.id };
      } else if (proposal.actionType === AiActionType.SCHEDULE_MEETING) {
        const meetingPayload = this.withCustomerContact(
          payload as AiMeetingActionPayloadDto,
        );
        const meeting = await this.meetings.createFromAiProposal(
          proposal.organizationId,
          creatorUserId,
          meetingPayload,
          {
            aiActionProposalId: proposalId,
            proposedByAgent: proposal.proposedByAgent,
            proposalId: proposal.proposalId,
          },
        );
        target = {
          type: AiActionTargetType.PLATFORM_MEETING,
          id: meeting.id,
        };
      } else if (proposal.actionType === AiActionType.UPDATE_CONTACT) {
        target = await this.executeContactUpdate(
          proposal.organizationId,
          creatorUserId,
          payload as AiContactUpdateActionPayloadDto,
        );
      } else if (proposal.actionType === AiActionType.CREATE_SUPPORT_TICKET) {
        const created = await this.supportTickets.createFromAiProposal(
          proposal.organizationId,
          creatorUserId,
          payload as AiSupportTicketActionPayloadDto,
          {
            aiActionProposalId: proposalId,
            proposedByAgent: proposal.proposedByAgent,
            source: proposal.source,
          },
        );
        target = { type: AiActionTargetType.SUPPORT_TICKET, id: created.id };
      } else if (proposal.actionType === AiActionType.UPDATE_CRM_RECORD) {
        const record = await this.crmMutations.executeUpdate(
          proposal.organizationId,
          payload as UpdateCrmRecordActionDto,
        );
        target = { type: AiActionTargetType.CRM_RECORD, id: record.id };
      } else {
        throw new BadRequestException(
          `Unsupported AI action type: ${String(proposal.actionType)}`,
        );
      }

      const executed = await this.repository.markExecuted(
        proposal.organizationId,
        proposalId,
        target,
      );
      if (!executed) {
        throw new ConflictException(
          'The proposal execution state changed unexpectedly',
        );
      }
      await this.auditLogs
        .create({
          organizationId: proposal.organizationId,
          userId: creatorUserId,
          action: 'AI_ACTION_PROPOSAL_EXECUTED',
          resourceType: target.type,
          resourceId: target.id,
          metadata: { proposalId, actionType: proposal.actionType },
        })
        .catch(() => undefined);
      return {
        proposal: this.toResponse(executed as StoredProposal),
        target,
      };
    } catch (error) {
      const message = this.errorMessage(error);
      // Provider operations cannot participate in a MongoDB transaction. Use
      // an atomic compare-and-set compensation instead: an execution error
      // returns the proposal to an editable/re-approvable state and clears the
      // stale approval lease. The provider error is retained for the UI.
      await this.repository.rollbackExecutionToPending(
        proposal.organizationId,
        proposalId,
        message,
        AiActionProposalStatus.EXECUTING,
      );
      await this.auditLogs
        .create({
          organizationId: proposal.organizationId,
          userId: creatorUserId,
          action: 'AI_ACTION_PROPOSAL_EXECUTION_ROLLED_BACK',
          resourceType: 'AiActionProposal',
          resourceId: proposalId,
          metadata: {
            actionType: proposal.actionType,
            error: message,
            restoredStatus: AiActionProposalStatus.PENDING,
          },
        })
        .catch(() => undefined);
      throw error;
    }
  }

  private async assertExecutionPreconditions(proposal: StoredProposal) {
    const payload = await this.validatePayload(
      proposal.actionType,
      proposal.payload,
      undefined,
      proposal.organizationId,
    );
    if (proposal.actionType === AiActionType.CREATE_TASK) {
      const taskPayload = this.withCustomerContact(
        payload as AiTaskActionPayloadDto,
      );
      await this.assertValidAssignee(
        proposal.organizationId,
        taskPayload.assignedToUserId,
      );
      return;
    }
    if (proposal.actionType === AiActionType.SCHEDULE_MEETING) {
      await this.meetings.assertAiProposalExecutable(
        proposal.organizationId,
        this.withCustomerContact(payload as AiMeetingActionPayloadDto),
      );
    }
  }

  /**
   * UPDATE_CONTACT: the lead status first (re-applying it on a retry is
   * harmless), then the AI note last, so a retried execution never logs the
   * note twice.
   */
  private async executeContactUpdate(
    organizationId: string,
    userId: string,
    payload: AiContactUpdateActionPayloadDto,
  ): Promise<{ type: AiActionTargetType; id: string }> {
    if (payload.leadStatus) {
      await this.contacts.update(organizationId, userId, payload.customerId, {
        leadStatus: payload.leadStatus,
      });
    }
    if (payload.note?.trim()) {
      await this.contactNotes.create(
        organizationId,
        userId,
        payload.customerId,
        { content: payload.note.trim() },
        CustomerNoteSource.AI,
      );
    }
    return { type: AiActionTargetType.CONTACT, id: payload.customerId };
  }

  private async storeAnalysisAction(
    organizationId: string,
    source: AiActionProposal['source'],
    requestId: string,
    action: AiAnalysisAction,
    analysis: AiAnalysisSummary,
    conversationId?: string,
    effectiveTimezone?: string,
    analysisSummary?: string,
  ) {
    if (!Object.values(AiActionType).includes(action.actionType)) {
      throw new BadRequestException('AI returned an unsupported action type');
    }
    const proposalId = `${requestId}:${action.actionId}`;
    const existing = await this.repository.findByProposalIdWithHash(
      organizationId,
      proposalId,
    );
    const returnedAgent = this.normalizeAgent(action.proposedByAgent);
    const proposedByAgent = existing
      ? returnedAgent.id === existing.proposedByAgent.id
        ? existing.proposedByAgent
        : returnedAgent
      : await this.resolveActiveAgent(returnedAgent.id);
    const returnedQuestions = this.normalizedQuestions(
      action.clarificationQuestions,
    );
    const inferredQuestions = this.inferScheduleClarificationQuestions(
      action,
      analysisSummary,
      returnedQuestions,
    );
    const questions = [...returnedQuestions, ...inferredQuestions];
    const status = questions.length
      ? AiActionProposalStatus.NEEDS_CLARIFICATION
      : AiActionProposalStatus.PENDING;
    const actionPayload = inferredQuestions.length
      ? this.withoutAssumedMeetingTime(action.payload)
      : action.payload;
    const timezoneAwarePayload = this.withEffectiveTimezone(
      action.actionType,
      actionPayload,
      effectiveTimezone,
    );
    const payload = questions.length
      ? timezoneAwarePayload
      : await this.validatePayload(
          action.actionType,
          timezoneAwarePayload,
          effectiveTimezone,
          organizationId,
        );
    const normalized = {
      organizationId,
      schemaVersion: '1.0',
      proposalId,
      requestId,
      ...(conversationId ? { conversationId } : {}),
      actionType: action.actionType,
      proposedByAgent,
      source,
      payload,
      confidence: action.confidence,
      evidence: action.evidence || [],
      analysis,
      clarificationQuestions: questions,
      clarificationAnswers: {},
      revision: 1,
      status,
    };
    const proposalHash = this.hash(this.stableStringify(normalized));
    if (existing) {
      if (existing.proposalHash !== proposalHash) {
        throw new ConflictException(
          'The AI action identifier was reused with different content',
        );
      }
      return {
        ...this.toResponse(existing as StoredProposal),
        duplicate: true,
      };
    }
    try {
      const created = await this.repository.create({
        ...normalized,
        proposalHash,
      });
      return {
        ...this.toResponse(created as StoredProposal),
        duplicate: false,
      };
    } catch (error) {
      if (!this.isDuplicateKey(error)) throw error;
      const raced = await this.repository.findByProposalIdWithHash(
        organizationId,
        proposalId,
      );
      if (!raced || raced.proposalHash !== proposalHash) throw error;
      return { ...this.toResponse(raced as StoredProposal), duplicate: true };
    }
  }

  private async updateAnalysisAction(
    proposal: StoredProposal,
    action: AiAnalysisAction,
    effectiveTimezone?: string,
  ) {
    const proposedByAgent = this.normalizeAgent(action.proposedByAgent);
    if (proposedByAgent.id !== proposal.proposedByAgent.id) {
      throw new BadRequestException(
        'AI cannot change a proposal agent identity during refinement',
      );
    }
    const questions = this.normalizedQuestions(action.clarificationQuestions);
    const timezoneAwarePayload = this.withEffectiveTimezone(
      action.actionType,
      action.payload,
      effectiveTimezone,
    );
    const payload = questions.length
      ? timezoneAwarePayload
      : await this.validatePayload(
          action.actionType,
          timezoneAwarePayload,
          effectiveTimezone,
          proposal.organizationId,
        );
    const next = await this.repository.applyClarificationResult(
      proposal.organizationId,
      String(proposal._id),
      {
        payload: payload as Record<string, unknown>,
        confidence: action.confidence,
        evidence: action.evidence || [],
        proposedByAgent: proposal.proposedByAgent,
        clarificationQuestions: questions,
        status: questions.length
          ? AiActionProposalStatus.NEEDS_CLARIFICATION
          : AiActionProposalStatus.PENDING,
      },
    );
    if (!next)
      throw new ConflictException('The AI clarification result was not saved');
    return this.toResponse(next as StoredProposal);
  }

  private normalizedQuestions(
    questions: AiAnalysisAction['clarificationQuestions'],
  ) {
    if (!questions?.length) return [];
    if (questions.length > 10) {
      throw new BadRequestException(
        'AI returned too many clarification questions',
      );
    }
    const ids = new Set<string>();
    return questions.map((question) => {
      const id = question.id?.trim();
      const field = question.field?.trim();
      const text = question.question?.trim();
      if (
        !id ||
        !field ||
        !text ||
        id.length > 128 ||
        field.length > 200 ||
        text.length > 2000 ||
        ids.has(id)
      ) {
        throw new BadRequestException(
          'AI returned an invalid clarification question',
        );
      }
      ids.add(id);
      return {
        id,
        field,
        question: text,
        ...(question.inputType?.trim()
          ? { inputType: question.inputType.trim() }
          : {}),
        required: question.required !== false,
        ...(question.options?.length
          ? {
              options: question.options.map((option) => ({
                label: this.boundedIdentifier(
                  option.label,
                  'clarification option label',
                  200,
                ),
                value: this.boundedIdentifier(
                  option.value,
                  'clarification option value',
                  200,
                ),
              })),
            }
          : {}),
      };
    });
  }

  private boundedIdentifier(value: string, name: string, maxLength: number) {
    const normalized = value?.trim();
    if (!normalized || normalized.length > maxLength) {
      throw new BadRequestException(`AI returned an invalid ${name}`);
    }
    return normalized;
  }

  /**
   * Prevent an AI service from silently turning an explicitly unknown meeting
   * time into midnight. The follow-up refinement flow will provide startsAt
   * after the user answers this question.
   */
  private inferScheduleClarificationQuestions(
    action: AiAnalysisAction,
    analysisSummary: string | undefined,
    returnedQuestions: AiClarificationQuestionInput[],
  ): AiClarificationQuestionInput[] {
    if (
      action.actionType !== AiActionType.SCHEDULE_MEETING ||
      returnedQuestions.some((question) => question.field === 'startsAt') ||
      !this.analysisSaysMeetingTimeIsUnknown(analysisSummary)
    ) {
      return [];
    }
    return [
      {
        id: 'meeting-start-time',
        field: 'startsAt',
        question: 'What date and time should this meeting start?',
        inputType: 'datetime',
        required: true,
      },
    ];
  }

  private analysisSaysMeetingTimeIsUnknown(summary?: string) {
    return (
      typeof summary === 'string' &&
      /(?:no|without)\s+(?:an?\s+)?(?:exact|specific)\s+(?:meeting\s+)?time\s+(?:was\s+)?(?:provided|specified)/i.test(
        summary,
      )
    );
  }

  private withoutAssumedMeetingTime(payload: Record<string, unknown>) {
    const remaining = { ...payload };
    delete remaining.startsAt;
    return remaining;
  }

  private validateAnalysisIdentity(
    source: AiActionProposal['source'],
    result: AiAnalysisResult,
    expectedRequestId?: string,
  ) {
    const requestId = result?.requestId?.trim();
    if (!requestId || requestId.length > 200) {
      throw new BadRequestException(
        'AI response requestId is required and must not exceed 200 characters',
      );
    }
    if (expectedRequestId && requestId !== expectedRequestId) {
      throw new BadRequestException(
        'AI response requestId does not match the submitted jobId',
      );
    }
    if (
      !result.source ||
      result.source.type !== source.type ||
      result.source.id !== source.id
    ) {
      throw new BadRequestException(
        'AI response source does not match the submitted source',
      );
    }
    return requestId;
  }

  private normalizeActions(actions: AiAnalysisResult['actions']) {
    if (!Array.isArray(actions)) {
      throw new BadRequestException('AI response actions must be an array');
    }
    const actionIds = new Set<string>();
    return actions.map((action) => {
      const actionId = this.normalizeActionId(action?.actionId);
      if (
        typeof action?.confidence !== 'number' ||
        !Number.isFinite(action.confidence) ||
        action.confidence < 0 ||
        action.confidence > 1
      ) {
        throw new BadRequestException(
          'AI action confidence must be a number from 0 to 1',
        );
      }
      if (actionIds.has(actionId)) {
        throw new BadRequestException(
          'AI returned duplicate actionId values in one response',
        );
      }
      actionIds.add(actionId);
      return { ...action, actionId };
    });
  }

  private normalizeActionId(value?: string) {
    const actionId = value?.trim();
    if (!actionId || actionId.length > 128) {
      throw new BadRequestException(
        'AI actionId is required and must not exceed 128 characters',
      );
    }
    return actionId;
  }

  private normalizeAnalysis(
    analysis: AiAnalysisSummary,
    actions: AiAnalysisAction[],
  ) {
    const score = analysis?.sentimentAnalysis?.score;
    const intelligence = analysis?.customerIntelligence;
    const patterns = analysis?.patternDetection;
    const requiredValues = [
      score?.positive,
      score?.neutral,
      score?.negative,
      intelligence?.healthScore,
    ];
    const optionalPatternValues = patterns
      ? Object.values(patterns).filter((value) => value !== undefined)
      : [];
    if (
      !score ||
      !intelligence ||
      !patterns ||
      requiredValues.some(
        (value) =>
          typeof value !== 'number' ||
          !Number.isFinite(value) ||
          value < 0 ||
          value > 100,
      ) ||
      optionalPatternValues.some(
        (value) =>
          typeof value !== 'number' ||
          !Number.isFinite(value) ||
          value < 0 ||
          value > 100,
      ) ||
      Math.abs(
        (score?.positive || 0) +
          (score?.neutral || 0) +
          (score?.negative || 0) -
          100,
      ) > 0.01 ||
      !intelligence.riskLevel?.trim()
    ) {
      throw new BadRequestException('AI returned an invalid analysis summary');
    }
    const summary = this.normalizeSummary(analysis.summary);
    const derivedConfidence = actions.length
      ? actions.reduce((total, action) => total + action.confidence, 0) /
        actions.length
      : undefined;
    const overallConfidence = analysis.overallConfidence ?? derivedConfidence;
    if (
      overallConfidence !== undefined &&
      (typeof overallConfidence !== 'number' ||
        !Number.isFinite(overallConfidence) ||
        overallConfidence < 0 ||
        overallConfidence > 1)
    ) {
      throw new BadRequestException(
        'AI overallConfidence must be a number from 0 to 1',
      );
    }
    const classifiedSegments = this.normalizeClassifiedSegments(
      analysis.classifiedSegments,
    );
    return {
      ...(summary ? { summary } : {}),
      ...(overallConfidence !== undefined ? { overallConfidence } : {}),
      sentimentAnalysis: {
        score: {
          positive: score.positive,
          neutral: score.neutral,
          negative: score.negative,
        },
      },
      customerIntelligence: {
        healthScore: intelligence.healthScore,
        riskLevel: intelligence.riskLevel.trim().toUpperCase(),
      },
      patternDetection: Object.fromEntries(
        Object.entries(patterns).filter(([, value]) => value !== undefined),
      ),
      classifiedSegments,
    };
  }

  private normalizeSummary(analysis: AiAnalysisSummary['summary']) {
    if (!analysis) return undefined;
    if (typeof analysis === 'string') {
      const text_summary = analysis.trim();
      if (text_summary.length > 10_000) {
        throw new BadRequestException('AI returned an invalid analysis summary');
      }
      return text_summary ? { text_summary, bullet_point: [] } : undefined;
    }
    const text_summary = analysis.text_summary?.trim();
    const bullet_point = analysis.bullet_point;
    if (
      (text_summary && text_summary.length > 10_000) ||
      (bullet_point &&
        (!Array.isArray(bullet_point) ||
          bullet_point.length > 100 ||
          bullet_point.some(
            (point) =>
              typeof point !== 'string' ||
              !point.trim() ||
              point.trim().length > 2_000,
          )))
    ) {
      throw new BadRequestException('AI returned an invalid analysis summary');
    }
    if (!text_summary && !bullet_point?.length) return undefined;
    return {
      ...(text_summary ? { text_summary } : {}),
      bullet_point: bullet_point?.map((point) => point.trim()) || [],
    };
  }

  private normalizeClassifiedSegments(
    segments: AiAnalysisSummary['classifiedSegments'],
  ) {
    if (!segments?.length) return [];
    if (segments.length > 500) {
      throw new BadRequestException(
        'AI returned too many classified transcript segments',
      );
    }
    const ids = new Set<string>();
    return segments.map((segment) => {
      const id = segment.id?.trim();
      const text = segment.text?.trim();
      if (
        !id ||
        id.length > 128 ||
        ids.has(id) ||
        !text ||
        text.length > 5000 ||
        !Object.values(TranscriptInsightCategory).includes(segment.category)
      ) {
        throw new BadRequestException(
          'AI returned an invalid classified transcript segment',
        );
      }
      const numericValues = [
        segment.startTimeSeconds,
        segment.endTimeSeconds,
      ].filter((value) => value !== undefined);
      if (
        numericValues.some(
          (value) =>
            typeof value !== 'number' || !Number.isFinite(value) || value < 0,
        ) ||
        (segment.confidence !== undefined &&
          (typeof segment.confidence !== 'number' ||
            !Number.isFinite(segment.confidence) ||
            segment.confidence < 0 ||
            segment.confidence > 1)) ||
        (segment.startTimeSeconds !== undefined &&
          segment.endTimeSeconds !== undefined &&
          segment.endTimeSeconds < segment.startTimeSeconds)
      ) {
        throw new BadRequestException(
          'AI returned invalid classified transcript segment timing or confidence',
        );
      }
      ids.add(id);
      return {
        id,
        category: segment.category,
        text,
        ...(segment.speaker?.trim() ? { speaker: segment.speaker.trim() } : {}),
        ...(segment.startTimeSeconds !== undefined
          ? { startTimeSeconds: segment.startTimeSeconds }
          : {}),
        ...(segment.endTimeSeconds !== undefined
          ? { endTimeSeconds: segment.endTimeSeconds }
          : {}),
        ...(segment.confidence !== undefined
          ? { confidence: segment.confidence }
          : {}),
      };
    });
  }

  private proposalAnalysis(
    analysis: ReturnType<AiActionsService['normalizeAnalysis']>,
  ) {
    return {
      sentimentAnalysis: analysis.sentimentAnalysis,
      customerIntelligence: analysis.customerIntelligence,
      patternDetection: analysis.patternDetection,
    };
  }

  private normalizeAgent(agent: AiAnalysisAction['proposedByAgent']) {
    const id = agent?.id?.trim();
    const name = agent?.name?.trim();
    if (
      !id ||
      !name ||
      id.length > 128 ||
      name.length > 200 ||
      !Object.values(AgentType).includes(agent.type)
    ) {
      throw new BadRequestException(
        'AI returned an invalid proposedByAgent; id, name, and type are required',
      );
    }
    return { id, name, type: agent.type };
  }

  private async resolveActiveAgent(id: string) {
    if (!isValidObjectId(id)) {
      throw new BadRequestException(
        'AI proposedByAgent.id must be a Main Backend agent MongoDB ObjectId',
      );
    }
    const registered = await this.repository.findActiveAgent(id);
    if (!registered) {
      throw new BadRequestException(
        'AI proposedByAgent is not an active platform agent',
      );
    }
    return { id, name: registered.name, type: registered.type };
  }

  private async validatePayload(
    actionType: AiActionType,
    payload: Record<string, unknown>,
    effectiveTimezone?: string,
    organizationId?: string,
  ): Promise<
    | AiTaskActionPayloadDto
    | AiMeetingActionPayloadDto
    | UpdateCrmRecordActionDto
    | AiContactUpdateActionPayloadDto
    | AiSupportTicketActionPayloadDto
  > {
    const normalizedPayload = this.withEffectiveTimezone(
      actionType,
      payload,
      effectiveTimezone,
    );
    const type = this.payloadType(actionType);
    const instance = plainToInstance(
      type as new () =>
        | AiTaskActionPayloadDto
        | AiMeetingActionPayloadDto
        | UpdateCrmRecordActionDto
        | AiContactUpdateActionPayloadDto
        | AiSupportTicketActionPayloadDto,
      normalizedPayload,
    );
    const errors = await validate(instance, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    if (errors.length) {
      throw new BadRequestException({
        message: `${actionType} payload is invalid`,
        errors: this.validationMessages(errors),
      });
    }
    if (actionType === AiActionType.UPDATE_CONTACT) {
      const update = instance as AiContactUpdateActionPayloadDto;
      if (update.note !== undefined && !update.note.trim()) delete update.note;
      if (!update.leadStatus && !update.note?.trim()) {
        throw new BadRequestException(
          'UPDATE_CONTACT payload requires leadStatus or note',
        );
      }
    }
    const customerId = (instance as { customerId?: string }).customerId;
    if (actionType !== AiActionType.UPDATE_CRM_RECORD && customerId) {
      if (!organizationId) {
        throw new BadRequestException(
          `${actionType} customer validation requires organization context`,
        );
      }
      await this.contacts.assertActiveIds(organizationId, [customerId]);
    }
    if (actionType === AiActionType.SCHEDULE_MEETING) {
      const meeting = instance as AiMeetingActionPayloadDto;
      if (!meeting.startsAt) {
        throw new BadRequestException(
          'SCHEDULE_MEETING payload requires startsAt',
        );
      }
      if (!meeting.timezone) {
        throw new BadRequestException(
          'SCHEDULE_MEETING payload requires an effective timezone',
        );
      }
      assertValidTimezone(meeting.timezone);
      if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(meeting.startsAt)) {
        throw new BadRequestException(
          'SCHEDULE_MEETING startsAt must include Z or an explicit UTC offset',
        );
      }
      meeting.startsAt = new Date(meeting.startsAt).toISOString();
    }
    if (actionType === AiActionType.UPDATE_CRM_RECORD) {
      if (!organizationId) {
        throw new BadRequestException(
          'UPDATE_CRM_RECORD validation requires organization context',
        );
      }
      return this.crmMutations.prepareUpdate(
        organizationId,
        instance as UpdateCrmRecordActionDto,
      );
    }
    return instance;
  }

  private payloadType(actionType: AiActionType) {
    switch (actionType) {
      case AiActionType.CREATE_TASK:
        return AiTaskActionPayloadDto;
      case AiActionType.SCHEDULE_MEETING:
        return AiMeetingActionPayloadDto;
      case AiActionType.UPDATE_CRM_RECORD:
        return UpdateCrmRecordActionDto;
      case AiActionType.UPDATE_CONTACT:
        return AiContactUpdateActionPayloadDto;
      case AiActionType.CREATE_SUPPORT_TICKET:
        return AiSupportTicketActionPayloadDto;
      default:
        throw new BadRequestException(
          `Unsupported AI action type: ${String(actionType)}`,
        );
    }
  }

  private async validateChatPayload(
    actionType: AiActionType,
    payload: Record<string, unknown>,
    effectiveTimezone?: string,
    organizationId?: string,
  ) {
    const validated = await this.validatePayload(
      actionType,
      payload,
      effectiveTimezone,
      organizationId,
    );
    if (
      actionType === AiActionType.SCHEDULE_MEETING &&
      !(validated as AiMeetingActionPayloadDto).invitees?.length
    ) {
      throw new BadRequestException(
        'SCHEDULE_MEETING chat payload requires at least one invitee email',
      );
    }
    return validated;
  }

  private withEffectiveTimezone(
    actionType: AiActionType,
    payload: Record<string, unknown>,
    effectiveTimezone?: string,
  ) {
    if (actionType !== AiActionType.SCHEDULE_MEETING) return payload;
    const explicitTimezone =
      typeof payload?.timezone === 'string' ? payload.timezone.trim() : '';
    const fallbackTimezone = effectiveTimezone?.trim() || '';
    const timezone = explicitTimezone || fallbackTimezone;
    if (!timezone) return { ...payload };
    assertValidTimezone(timezone);
    return { ...payload, timezone };
  }

  /**
   * AI uses a singular customerId because one chat proposal is grounded to one
   * confirmed customer. Task and meeting aggregates keep their existing,
   * reusable multi-customer representation in contactIds.
   */
  private withCustomerContact<
    T extends AiTaskActionPayloadDto | AiMeetingActionPayloadDto,
  >(payload: T): Omit<T, 'customerId'> & { contactIds?: string[] } {
    const { customerId, ...actionPayload } = payload;
    return {
      ...actionPayload,
      ...(customerId ? { contactIds: [customerId] } : {}),
    };
  }

  private async assertValidAssignee(
    organizationId: string,
    assignedToUserId?: string,
  ) {
    if (!assignedToUserId) return;
    if (!isValidObjectId(assignedToUserId)) {
      throw new BadRequestException('assignedToUserId is invalid');
    }
    const user = await this.users.findById(assignedToUserId);
    if (!user || user.organizationId !== organizationId) {
      throw new BadRequestException(
        'assignedToUserId must belong to the proposal organization',
      );
    }
  }

  private async getStored(organizationId: string, id: string) {
    this.assertObjectId(id);
    const proposal = await this.repository.findById(organizationId, id);
    if (!proposal) throw new NotFoundException('AI action proposal not found');
    return proposal as StoredProposal;
  }

  private assertClarificationQuestion(
    proposal: StoredProposal,
    questionId: string,
  ) {
    if (proposal.status !== AiActionProposalStatus.NEEDS_CLARIFICATION) {
      throw new ConflictException(
        `Only a clarification proposal can be answered; current status is ${proposal.status}`,
      );
    }
    const question = proposal.clarificationQuestions?.find(
      (item) => item.id === questionId,
    );
    if (!question) {
      throw new BadRequestException('Unknown clarification question');
    }
  }

  private reviewer(actor: RequestUser) {
    return {
      id: actor.id,
      name: `${actor.firstName} ${actor.lastName}`.trim(),
    };
  }

  private toResponse(proposal: StoredProposal) {
    const value =
      'toObject' in proposal && typeof proposal.toObject === 'function'
        ? (proposal.toObject() as Record<string, unknown>)
        : ({ ...proposal } as Record<string, unknown>);
    const { _id, __v, proposalHash, ...response } = value;
    void __v;
    void proposalHash;
    return { id: String(_id), ...response };
  }

  private toActionCenterTask(proposal: StoredProposal) {
    const response = this.toResponse(proposal);
    const payload = proposal.payload as Record<string, unknown>;
    return {
      ...this.actionCenterCommon(response),
      title: payload.title,
      description: payload.description,
      priority: payload.priority || 'MEDIUM',
      dueDate: payload.dueDate,
      assignedToUserId: payload.assignedToUserId,
      department: payload.department,
      estimatedDurationMinutes: payload.estimatedDurationMinutes,
      tags: payload.tags,
      customerId: payload.customerId,
    };
  }

  private toActionCenterMeeting(proposal: StoredProposal) {
    const response = this.toResponse(proposal);
    const payload = proposal.payload as Record<string, unknown>;
    return {
      ...this.actionCenterCommon(response),
      title: payload.title,
      agenda: payload.agenda,
      platform: payload.platform,
      startsAt: payload.startsAt,
      durationMinutes: payload.durationMinutes,
      timezone: payload.timezone,
      invitees: payload.invitees,
      customerId: payload.customerId,
    };
  }

  private actionCenterCommon(proposal: Record<string, unknown>) {
    const status = proposal.status as AiActionProposalStatus;
    return {
      id: proposal.id,
      proposalId: proposal.proposalId,
      actionType: proposal.actionType,
      proposedByAgent: proposal.proposedByAgent,
      source: proposal.source,
      confidence: proposal.confidence,
      revision: proposal.revision,
      status,
      clarificationQuestions: Array.isArray(proposal.clarificationQuestions)
        ? proposal.clarificationQuestions
        : [],
      clarificationAnswers:
        proposal.clarificationAnswers &&
        typeof proposal.clarificationAnswers === 'object'
          ? proposal.clarificationAnswers
          : {},
      canApprove: status === AiActionProposalStatus.PENDING,
      canReject: status === AiActionProposalStatus.PENDING,
      canRetry: status === AiActionProposalStatus.FAILED,
      targetResourceType: proposal.targetResourceType,
      targetResourceId: proposal.targetResourceId,
      executionError: proposal.executionError,
      createdAt: proposal.createdAt,
      updatedAt: proposal.updatedAt,
    };
  }

  private actionSummaryStatusKey(
    status: AiActionProposalStatus,
  ): AiActionSummaryCountKey {
    const keys: Record<AiActionProposalStatus, AiActionSummaryCountKey> = {
      [AiActionProposalStatus.ANALYZING]: 'analyzing',
      [AiActionProposalStatus.NEEDS_CLARIFICATION]: 'needsClarification',
      [AiActionProposalStatus.PENDING]: 'pending',
      [AiActionProposalStatus.APPROVED]: 'approved',
      [AiActionProposalStatus.REJECTED]: 'rejected',
      [AiActionProposalStatus.EXECUTING]: 'executing',
      [AiActionProposalStatus.EXECUTED]: 'executed',
      [AiActionProposalStatus.FAILED]: 'failed',
    };
    return keys[status];
  }

  private validationMessages(errors: ValidationError[]): string[] {
    return errors.flatMap((error) => [
      ...Object.values(error.constraints || {}),
      ...this.validationMessages(error.children || []),
    ]);
  }

  private assertObjectId(id: string) {
    if (!isValidObjectId(id)) {
      throw new BadRequestException('Invalid AI action proposal id');
    }
  }

  private stableStringify(value: unknown): string {
    if (Array.isArray(value)) {
      return `[${value.map((item) => this.stableStringify(item)).join(',')}]`;
    }
    if (value && typeof value === 'object') {
      const entries = Object.entries(value as Record<string, unknown>).sort(
        ([left], [right]) => left.localeCompare(right),
      );
      return `{${entries
        .map(
          ([key, entry]) =>
            `${JSON.stringify(key)}:${this.stableStringify(entry)}`,
        )
        .join(',')}}`;
    }
    return JSON.stringify(value);
  }

  private hash(value: string) {
    return crypto.createHash('sha256').update(value).digest('hex');
  }

  private errorMessage(error: unknown) {
    return (error instanceof Error ? error.message : 'Unknown error').slice(
      0,
      2000,
    );
  }

  private isDuplicateKey(error: unknown) {
    return (
      !!error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 11000
    );
  }
}
