import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import crypto from 'crypto';
import { Model } from 'mongoose';
import { AgentStatus } from '../../common/enums/agent-status.enum';
import {
  BriefingFactAvailability,
  ExecutiveBriefingType,
  StrategicNoteKind,
} from '../../common/enums/executive-briefing.enum';
import {
  aiIsoTimestamp,
  boundedAiText,
  boundedRows,
  createAiFact,
} from '../../common/helpers/ai-fact.helper';
import { TaskDepartment } from '../../common/enums/task-department.enum';
import { TaskStatus } from '../../common/enums/task-status.enum';
import { UserRole } from '../../common/enums/user-role.enum';
import { localDayRange } from '../../common/helpers/local-date-range.helper';
import { Agent } from '../../database/schemas/agent.schema';
import {
  AiActionProposal,
  AiActionProposalStatus,
} from '../../database/schemas/ai-action-proposal.schema';
import { AiSourceAnalysis } from '../../database/schemas/ai-source-analysis.schema';
import { ManagedCalendarEvent } from '../../database/schemas/managed-calendar-event.schema';
import { Organization } from '../../database/schemas/organization.schema';
import { PlatformMeeting } from '../../database/schemas/platform-meeting.schema';
import { TaskItem } from '../../database/schemas/task-item.schema';
import { User } from '../../database/schemas/user.schema';
import { StrategicNote } from '../../database/schemas/strategic-note.schema';
import { AgentActivityService } from '../ai-telemetry/agent-activity.service';
import { CrmBriefingFactsService } from '../crm/crm-briefing-facts.service';
import { OrganizationAgentSettingsService } from '../organization-agent-settings/organization-agent-settings.service';
import { RoiBriefingFactsService } from '../roi-dashboard/roi-briefing-facts.service';
import { CustomerHealthBriefingFactsService } from '../contacts/customer-health-briefing-facts.service';
import { SupportBriefingFactsService } from '../support-requests/support-briefing-facts.service';
import { executiveBriefingPeriod } from './executive-briefing-period';
import {
  BriefingFact,
  BriefingFactGroup,
  ExecutiveBriefingAiRequest,
  ExecutiveBriefingFacts,
  PreparedExecutiveBriefing,
} from './executive-briefing.types';
import { aiAnalysisSummaryText } from '../../common/helpers/ai-analysis-summary.helper';

const FACT_LIMITS = {
  tasks: 100,
  meetings: 100,
  proposals: 100,
  analyses: 50,
  agents: 50,
  activities: 100,
  strategicNotes: 20,
} as const;

type BriefingTaskRow = Record<string, unknown> & {
  department?: TaskDepartment;
  status?: TaskStatus;
  title?: string;
  description?: string;
  assignedToUserId?: string;
  priority?: string;
  dueDate?: Date | string;
  completedAt?: Date | string;
  updatedAt?: Date | string;
  dependencies?: Array<{ title?: string; isComplete?: boolean }>;
};

@Injectable()
export class ExecutiveBriefingFactsService {
  constructor(
    @InjectModel(Organization.name)
    private readonly organizations: Model<Organization>,
    @InjectModel(User.name)
    private readonly users: Model<User>,
    @InjectModel(Agent.name)
    private readonly agents: Model<Agent>,
    @InjectModel(TaskItem.name)
    private readonly tasks: Model<TaskItem>,
    @InjectModel(PlatformMeeting.name)
    private readonly meetings: Model<PlatformMeeting>,
    @InjectModel(ManagedCalendarEvent.name)
    private readonly calendarEvents: Model<ManagedCalendarEvent>,
    @InjectModel(AiActionProposal.name)
    private readonly proposals: Model<AiActionProposal>,
    @InjectModel(AiSourceAnalysis.name)
    private readonly analyses: Model<AiSourceAnalysis>,
    @InjectModel(StrategicNote.name)
    private readonly strategicNotes: Model<StrategicNote>,
    private readonly activities: AgentActivityService,
    private readonly crmFacts: CrmBriefingFactsService,
    private readonly agentSettings: OrganizationAgentSettingsService,
    private readonly roiFacts: RoiBriefingFactsService,
    private readonly customerHealthFacts: CustomerHealthBriefingFactsService,
    private readonly supportFacts: SupportBriefingFactsService,
  ) {}

  async prepare(
    organizationId: string,
    requesterUserId: string,
    type: ExecutiveBriefingType,
    asOf = new Date(),
  ): Promise<PreparedExecutiveBriefing> {
    const [organization, requester] = await Promise.all([
      this.organizations
        .findOne({ _id: organizationId, status: 'ACTIVE' })
        .lean()
        .exec(),
      this.users
        .findOne({ _id: requesterUserId, organizationId })
        .lean()
        .exec(),
    ]);
    if (!organization) throw new NotFoundException('Organization not found');
    if (!requester) throw new NotFoundException('Requester not found');

    const timezone = requester.timezone || organization.timezone || 'UTC';
    const period = executiveBriefingPeriod(type, asOf, timezone);
    const start = new Date(period.start);
    const end = new Date(period.end);
    const activityEnd = new Date(Math.min(end.getTime(), asOf.getTime()));
    const nextDayEnd = localDayRange(new Date(end.getTime() + 1), timezone).end;
    const [
      taskRows,
      meetingRows,
      calendarRows,
      proposalRows,
      analysisRows,
      agents,
      activityRows,
      aiHealth,
      strategicNoteRows,
      crmFacts,
      agentPolicy,
      roiFacts,
      customerHealthFacts,
      supportFacts,
    ] = await Promise.all([
      this.tasks
        .find({
          organizationId,
          $or: [
            { dueDate: { $gte: start, $lt: end } },
            ...(type === ExecutiveBriefingType.TEAM_CHALLENGES
              ? [{ dueDate: { $gte: end, $lt: nextDayEnd } }]
              : []),
            { updatedAt: { $gte: start, $lt: end } },
            { status: { $in: [TaskStatus.BLOCKED, TaskStatus.WAITING] } },
          ],
        })
        .select(
          'title description assignedToUserId department priority status dueDate completedAt estimatedDurationMinutes dependencies subtasks tags createdAt updatedAt',
        )
        .sort({ dueDate: 1, updatedAt: -1, _id: -1 })
        .limit(FACT_LIMITS.tasks + 1)
        .lean()
        .exec(),
      this.meetings
        .find({ organizationId, startsAt: { $gte: start, $lt: end } })
        .select(
          'platform title agenda startsAt endsAt durationMinutes timezone status botRequested createdAt updatedAt',
        )
        .sort({ startsAt: 1, _id: 1 })
        .limit(FACT_LIMITS.meetings + 1)
        .lean()
        .exec(),
      this.calendarEvents
        .find({ organizationId, startsAt: { $gte: start, $lt: end } })
        .select(
          'provider title description meetingType urgency startsAt endsAt timezone status createdAt updatedAt',
        )
        .sort({ startsAt: 1, _id: 1 })
        .limit(FACT_LIMITS.meetings + 1)
        .lean()
        .exec(),
      this.proposals
        .find({
          organizationId,
          $or: [
            { updatedAt: { $gte: start, $lt: end } },
            {
              status: {
                $in: [
                  AiActionProposalStatus.NEEDS_CLARIFICATION,
                  AiActionProposalStatus.PENDING,
                  AiActionProposalStatus.FAILED,
                ],
              },
            },
          ],
        })
        .select(
          'proposalId actionType proposedByAgent source payload confidence clarificationQuestions clarificationAnswers status targetResourceType targetResourceId executionError executedAt createdAt updatedAt',
        )
        .sort({ updatedAt: -1, _id: -1 })
        .limit(FACT_LIMITS.proposals + 1)
        .lean()
        .exec(),
      this.analyses
        .find({ organizationId, updatedAt: { $gte: start, $lt: end } })
        .select(
          'source summary overallConfidence sentimentAnalysis customerIntelligence patternDetection classifiedSegments createdAt updatedAt',
        )
        .sort({ updatedAt: -1, _id: -1 })
        .limit(FACT_LIMITS.analyses + 1)
        .lean()
        .exec(),
      this.agents
        .find({ status: AgentStatus.ACTIVE })
        .select('name type status')
        .sort({ type: 1, name: 1 })
        .limit(FACT_LIMITS.agents)
        .lean()
        .exec(),
      this.activities.list(
        organizationId,
        { from: start, to: activityEnd },
        FACT_LIMITS.activities + 1,
      ),
      this.activities.healthSnapshot(organizationId, {
        from: start,
        to: activityEnd,
      }),
      this.strategicNotes
        .find({
          organizationId,
          deletedAt: { $exists: false },
          appliesTo: type,
          validFrom: { $lt: end },
          $or: [
            { validUntil: { $exists: false } },
            { validUntil: { $gte: start } },
          ],
        })
        .select(
          'createdByUserId title kind content appliesTo validFrom validUntil createdAt updatedAt',
        )
        .sort({ validFrom: -1, createdAt: -1, _id: -1 })
        .limit(FACT_LIMITS.strategicNotes + 1)
        .lean()
        .exec(),
      this.crmFacts.prepare({ organizationId, from: start, to: end }),
      this.agentSettings.policyContract(organizationId),
      this.roiFacts.prepare({
        organizationId,
        from: start,
        to: end,
        capturedAt: activityEnd,
        organizationCurrency: organization.defaultCurrency,
      }),
      this.customerHealthFacts.prepare({
        organizationId,
        from: start,
        to: activityEnd,
      }),
      this.supportFacts.prepare({
        organizationId,
        from: start,
        to: activityEnd,
      }),
    ]);

    const boundedTasks = boundedRows(taskRows, FACT_LIMITS.tasks);
    const boundedMeetings = boundedRows(meetingRows, FACT_LIMITS.meetings);
    const boundedCalendar = boundedRows(calendarRows, FACT_LIMITS.meetings);
    const boundedProposals = boundedRows(proposalRows, FACT_LIMITS.proposals);
    const boundedAnalyses = boundedRows(analysisRows, FACT_LIMITS.analyses);
    const boundedActivities = boundedRows(activityRows, FACT_LIMITS.activities);
    const boundedNotes = boundedRows(
      strategicNoteRows,
      FACT_LIMITS.strategicNotes,
    );
    const assigneeIds = [
      ...new Set(
        boundedTasks.items
          .map((task) => task.assignedToUserId)
          .filter((id): id is string => typeof id === 'string' && !!id),
      ),
    ];
    const assignees = assigneeIds.length
      ? await this.users
          .find({ organizationId, _id: { $in: assigneeIds } })
          .select('firstName lastName')
          .lean()
          .exec()
      : [];
    const assigneeNames = new Map(
      assignees.map((user) => [
        String(user._id),
        `${user.firstName} ${user.lastName}`.trim(),
      ]),
    );

    const taskFacts = boundedTasks.items.map((task) =>
      createAiFact('task', 'TASK', task, {
        title: task.title,
        description: boundedAiText(task.description, 2_000),
        assignedToUserId: task.assignedToUserId,
        assigneeName: task.assignedToUserId
          ? assigneeNames.get(task.assignedToUserId)
          : undefined,
        department: task.department,
        priority: task.priority,
        status: task.status,
        dueDate: aiIsoTimestamp(task.dueDate),
        completedAt: aiIsoTimestamp(task.completedAt),
        updatedAt: aiIsoTimestamp(
          (task as unknown as Record<string, unknown>).updatedAt,
        ),
        estimatedDurationMinutes: task.estimatedDurationMinutes,
        dependencies: Array.isArray(task.dependencies)
          ? task.dependencies.slice(0, 25)
          : [],
        subtasks: Array.isArray(task.subtasks)
          ? task.subtasks.slice(0, 25)
          : [],
        tags: Array.isArray(task.tags) ? task.tags.slice(0, 20) : [],
      }),
    );
    const meetingFacts = [
      ...boundedMeetings.items.map((meeting) =>
        createAiFact('meeting', 'PLATFORM_MEETING', meeting, {
          platform: meeting.platform,
          title: meeting.title,
          agenda: boundedAiText(meeting.agenda, 2_000),
          startsAt: aiIsoTimestamp(meeting.startsAt),
          endsAt: aiIsoTimestamp(meeting.endsAt),
          durationMinutes: meeting.durationMinutes,
          timezone: meeting.timezone,
          status: meeting.status,
          botRequested: meeting.botRequested,
        }),
      ),
      ...boundedCalendar.items.map((event) =>
        createAiFact('calendar-event', 'CALENDAR_EVENT', event, {
          provider: event.provider,
          title: event.title,
          description: boundedAiText(event.description, 2_000),
          meetingType: event.meetingType,
          urgency: event.urgency,
          startsAt: aiIsoTimestamp(event.startsAt),
          endsAt: aiIsoTimestamp(event.endsAt),
          timezone: event.timezone,
          status: event.status,
        }),
      ),
    ];
    const proposalFacts = boundedProposals.items.map((proposal) =>
      createAiFact('proposal', 'AI_ACTION_PROPOSAL', proposal, {
        proposalId: proposal.proposalId,
        title:
          proposal.payload && typeof proposal.payload === 'object'
            ? (proposal.payload as Record<string, unknown>).title
            : undefined,
        actionType: proposal.actionType,
        proposedByAgent: proposal.proposedByAgent,
        source: proposal.source,
        payload: proposal.payload,
        confidence: proposal.confidence,
        clarificationQuestions: proposal.clarificationQuestions,
        clarificationAnswers: proposal.clarificationAnswers,
        status: proposal.status,
        targetResourceType: proposal.targetResourceType,
        targetResourceId: proposal.targetResourceId,
        error: boundedAiText(proposal.executionError, 1_000),
        updatedAt: aiIsoTimestamp(
          (proposal as unknown as Record<string, unknown>).updatedAt,
        ),
        executedAt: aiIsoTimestamp(proposal.executedAt),
      }),
    );
    const analysisFacts = boundedAnalyses.items.map((analysis) =>
      createAiFact('analysis', 'AI_SOURCE_ANALYSIS', analysis, {
        title: 'AI source analysis',
        sourceType:
          analysis.source && typeof analysis.source === 'object'
            ? (analysis.source as Record<string, unknown>).type
            : undefined,
        source: analysis.source,
        summary: boundedAiText(aiAnalysisSummaryText(analysis.summary), 5_000),
        analyzedAt: aiIsoTimestamp(
          (analysis as unknown as Record<string, unknown>).updatedAt,
        ),
        overallConfidence: analysis.overallConfidence,
        sentimentAnalysis: analysis.sentimentAnalysis,
        customerIntelligence: analysis.customerIntelligence,
        patternDetection: analysis.patternDetection,
        classifiedSegments: Array.isArray(analysis.classifiedSegments)
          ? analysis.classifiedSegments.slice(0, 50)
          : [],
      }),
    );
    const activityFacts = boundedActivities.items.map((activity) =>
      createAiFact(
        'agent-activity',
        'AGENT_ACTIVITY',
        activity as unknown as Record<string, unknown>,
        {
          title: `${activity.agentName || activity.agentType || 'AI agent'}: ${activity.operationType}`,
          detail:
            activity.status === 'FAILED'
              ? boundedAiText(activity.failureMessage, 1_000)
              : `AI operation ${activity.status.toLowerCase()}`,
          agentId: activity.agentId,
          agentName: activity.agentName,
          agentType: activity.agentType,
          operationType: activity.operationType,
          jobId: activity.jobId,
          runId: activity.runId,
          sourceType: activity.sourceType,
          sourceId: activity.sourceId,
          status: activity.status,
          startedAt: aiIsoTimestamp(activity.startedAt),
          completedAt: aiIsoTimestamp(activity.completedAt),
          latencyMs: activity.latencyMs,
          attempt: activity.attempt,
          failureCode: activity.failureCode,
          failureMessage: boundedAiText(activity.failureMessage, 1_000),
          metadata: activity.metadata,
        },
      ),
    );
    const focusFacts = this.primaryFocusFacts(
      boundedTasks.items as unknown as BriefingTaskRow[],
      activityEnd,
      period,
    );
    const operationalFacts = this.operationalSummaryFacts(
      boundedTasks.items as unknown as BriefingTaskRow[],
      meetingFacts,
      activityEnd,
      period,
    );
    const agentActivitySummaryFacts = this.agentActivitySummaryFacts(
      boundedActivities.items as unknown as Array<Record<string, unknown>>,
      activityEnd,
      period,
    );
    const teamChallengeTaskFacts = this.teamChallengeTaskFacts(
      type,
      boundedTasks.items as unknown as BriefingTaskRow[],
      activityEnd,
      end,
      nextDayEnd,
      period,
    );
    const weeklyReviewTaskFacts = this.weeklyReviewTaskFacts(
      type,
      boundedTasks.items as unknown as BriefingTaskRow[],
      activityEnd,
      period,
    );
    const healthDerivation = `Calculated from ${aiHealth.truncated ? 'the first 10,000 persisted' : 'persisted'} AI runtime activity records in the period; this is not a model-accuracy score.`;
    const healthMetrics: Array<{
      key: string;
      title: string;
      value: number | null;
      unit: 'COUNT' | 'PERCENT' | 'MINUTES';
    }> = [
      {
        key: 'total-runs',
        title: 'AI runs',
        value: aiHealth.totalRuns,
        unit: 'COUNT',
      },
      {
        key: 'completed-runs',
        title: 'Completed AI runs',
        value: aiHealth.completedRuns,
        unit: 'COUNT',
      },
      {
        key: 'succeeded',
        title: 'Successful AI runs',
        value: aiHealth.succeeded,
        unit: 'COUNT',
      },
      {
        key: 'failed',
        title: 'Failed AI runs',
        value: aiHealth.failed,
        unit: 'COUNT',
      },
      {
        key: 'running',
        title: 'Running AI jobs',
        value: aiHealth.running,
        unit: 'COUNT',
      },
      {
        key: 'skipped',
        title: 'Skipped AI jobs',
        value: aiHealth.skipped,
        unit: 'COUNT',
      },
      {
        key: 'success-rate',
        title: 'AI job success rate',
        value: aiHealth.successRatePercent,
        unit: 'PERCENT',
      },
      {
        key: 'average-latency',
        title: 'Average AI job latency',
        value:
          aiHealth.averageLatencyMs === null
            ? null
            : Number((aiHealth.averageLatencyMs / 60_000).toFixed(2)),
        unit: 'MINUTES',
      },
      {
        key: 'p95-latency',
        title: 'P95 AI job latency',
        value:
          aiHealth.p95LatencyMs === null
            ? null
            : Number((aiHealth.p95LatencyMs / 60_000).toFixed(2)),
        unit: 'MINUTES',
      },
    ];
    const aiHealthFacts: BriefingFact[] = healthMetrics
      .filter((metric) => metric.value !== null)
      .map((metric) => ({
        id: `ai-health-${metric.key}-${period.start}-${period.end}`,
        sourceType: 'DERIVED_AGGREGATE',
        sourceId: `runtime-health:${metric.key}:${period.start}:${period.end}`,
        capturedAt: activityEnd.toISOString(),
        data: {
          title: metric.title,
          value: metric.value,
          unit: metric.unit,
          derivation: healthDerivation,
        },
      }));
    const strategicNoteFacts = boundedNotes.items.map((note) =>
      createAiFact(
        'strategic-note',
        'STRATEGIC_NOTE',
        note as unknown as Record<string, unknown>,
        {
          title: note.title || 'CEO strategic note',
          kind: note.kind || StrategicNoteKind.NOTE,
          createdByUserId: note.createdByUserId,
          text: boundedAiText(note.content, 5_000),
          appliesTo: note.appliesTo,
          validFrom: aiIsoTimestamp(note.validFrom),
          validUntil: aiIsoTimestamp(note.validUntil),
        },
      ),
    );
    const marketingTaskFacts = this.departmentTaskFacts(
      boundedTasks.items as unknown as BriefingTaskRow[],
      TaskDepartment.MARKETING,
      'marketing',
      activityEnd,
      period,
    );
    const marketingLeadFacts = crmFacts.customers.items
      .filter((fact) => {
        const objectType = fact.data.objectType;
        return (
          typeof objectType === 'string' &&
          ['lead', 'leads'].includes(objectType.toLowerCase())
        );
      })
      .map((fact) => ({
        ...fact,
        id: `marketing-lead-${fact.id}`,
        sourceType: 'CRM_MARKETING_LEAD',
        data: {
          ...fact.data,
          scope:
            'Synchronized CRM lead record; campaign spend, impressions, conversion rate, and ROAS are not inferred.',
        },
      }));
    const productDesignFacts = this.departmentTaskFacts(
      boundedTasks.items as unknown as BriefingTaskRow[],
      TaskDepartment.DESIGN,
      'product-design',
      activityEnd,
      period,
    );
    const unavailable = (): BriefingFactGroup => ({
      availability: BriefingFactAvailability.UNAVAILABLE,
      items: [],
    });
    const facts: ExecutiveBriefingFacts = {
      tasks: this.available(
        [
          ...focusFacts,
          ...operationalFacts,
          ...teamChallengeTaskFacts,
          ...weeklyReviewTaskFacts,
          ...taskFacts,
        ],
        boundedTasks.truncated,
      ),
      meetings: this.available(
        meetingFacts,
        boundedMeetings.truncated || boundedCalendar.truncated,
      ),
      actionProposals: this.available(
        proposalFacts,
        boundedProposals.truncated,
      ),
      sourceAnalyses: this.available(analysisFacts, boundedAnalyses.truncated),
      agentActivity: this.available(
        [...agentActivitySummaryFacts, ...activityFacts],
        boundedActivities.truncated,
      ),
      sales: crmFacts.sales,
      customers: this.mergeCoverageGroups(
        crmFacts.customers,
        customerHealthFacts,
      ),
      support: supportFacts,
      finance: unavailable(),
      vendors: unavailable(),
      marketing: this.domainProgressGroup([
        ...marketingTaskFacts,
        ...marketingLeadFacts,
      ]),
      productDesign: this.domainProgressGroup(productDesignFacts),
      roi: roiFacts,
      aiQuality: {
        availability: aiHealth.truncated
          ? BriefingFactAvailability.PARTIAL
          : BriefingFactAvailability.AVAILABLE,
        items: aiHealthFacts,
      },
      strategicNotes: this.available(
        [
          ...this.weeklyStrategicSummaryFacts(
            type,
            boundedNotes.items as unknown as Array<Record<string, unknown>>,
            activityEnd,
            period,
          ),
          ...strategicNoteFacts,
        ],
        boundedNotes.truncated,
      ),
    };
    const scopeHash = this.scopeHash(
      organizationId,
      requesterUserId,
      requester.role,
    );
    const inputIdentity = {
      schemaVersion: '1.0',
      organizationId,
      briefingType: type,
      period,
      requester: { userId: requesterUserId, scopeHash },
      organization: {
        name: organization.name,
        industry: organization.industry,
      },
      agents: agents
        .filter((agent) => {
          const override = agentPolicy.overrides.find(
            (item) => item.agentId === String(agent._id),
          );
          return override?.enabled ?? agentPolicy.defaults.enabled;
        })
        .map((agent) => ({
          id: String(agent._id),
          name: agent.name,
          type: agent.type,
          status: agent.status,
        })),
      agentPolicy,
      facts,
    };
    const inputHash = this.hash(this.stableStringify(inputIdentity));
    const shortScope = scopeHash.slice(0, 12);
    const shortInput = inputHash.slice(0, 16);
    const periodKey = period.start.slice(0, 10);
    const jobId = `briefing-${organizationId}-${shortScope}-${type.toLowerCase()}-${periodKey}-${shortInput}`;
    const idempotencyKey = `${jobId}-${inputHash}`;
    const input: ExecutiveBriefingAiRequest = {
      ...inputIdentity,
      schemaVersion: '1.0',
      jobId,
      idempotencyKey,
      requester: {
        userId: requesterUserId,
        name: `${requester.firstName} ${requester.lastName}`.trim(),
        language: requester.language || organization.language || 'en',
        scopeHash,
      },
      organization: {
        name: organization.name,
        ...(organization.industry ? { industry: organization.industry } : {}),
      },
      agents: inputIdentity.agents,
      generatedAt: new Date().toISOString(),
    };
    return { input, inputHash, requesterScopeHash: scopeHash };
  }

  scopeHash(organizationId: string, userId: string, role: UserRole) {
    return this.hash(this.stableStringify({ organizationId, userId, role }));
  }

  private available(
    items: BriefingFact[],
    truncated = false,
  ): BriefingFactGroup {
    return {
      availability: truncated
        ? BriefingFactAvailability.PARTIAL
        : BriefingFactAvailability.AVAILABLE,
      items,
    };
  }

  private mergeCoverageGroups(
    first: BriefingFactGroup,
    second: BriefingFactGroup,
  ): BriefingFactGroup {
    const items = [...first.items, ...second.items];
    if (
      first.availability === BriefingFactAvailability.UNAVAILABLE &&
      second.availability === BriefingFactAvailability.UNAVAILABLE
    ) {
      return { availability: BriefingFactAvailability.UNAVAILABLE, items };
    }
    // A complete CRM sync plus some interaction snapshots still does not prove
    // health coverage for every customer. Keep the combined domain partial
    // until a persisted population-coverage model exists.
    return { availability: BriefingFactAvailability.PARTIAL, items };
  }

  private departmentTaskFacts(
    tasks: BriefingTaskRow[],
    department: TaskDepartment,
    prefix: string,
    capturedAt: Date,
    period: { start: string; end: string },
  ): BriefingFact[] {
    const scoped = tasks.filter((task) => task.department === department);
    if (!scoped.length) return [];
    const completed = scoped.filter(
      (task) => task.status === TaskStatus.COMPLETED,
    ).length;
    const overdue = scoped.filter((task) => {
      const dueDate = aiIsoTimestamp(task.dueDate);
      return (
        task.status !== TaskStatus.COMPLETED &&
        !!dueDate &&
        new Date(dueDate).getTime() < capturedAt.getTime()
      );
    }).length;
    const blocked = scoped.filter(
      (task) =>
        task.status === TaskStatus.BLOCKED ||
        task.status === TaskStatus.WAITING,
    ).length;
    const taskFacts = scoped.map((task) =>
      createAiFact(`${prefix}-task`, 'TASK', task, {
        title: task.title,
        description: boundedAiText(task.description, 2_000),
        assignedToUserId: task.assignedToUserId,
        status: task.status,
        priority: task.priority,
        dueDate: aiIsoTimestamp(task.dueDate),
        completedAt: aiIsoTimestamp(task.completedAt),
        scope: `${department} task-management data only; domain outcome metrics are not inferred.`,
      }),
    );
    return [
      {
        id: `${prefix}-task-summary-${period.start}-${period.end}`,
        sourceType: 'DERIVED_TASK_METRIC',
        sourceId: `${prefix}:tasks:${period.start}:${period.end}`,
        capturedAt: capturedAt.toISOString(),
        data: {
          title: `${department} task progress`,
          totalTasks: scoped.length,
          completedTasks: completed,
          openTasks: scoped.length - completed,
          overdueTasks: overdue,
          blockedOrWaitingTasks: blocked,
          completionRatePercent: Number(
            ((completed / scoped.length) * 100).toFixed(2),
          ),
          scope: `${department} task-management coverage only; campaign, asset-readiness, creative-approval, and brand-consistency outcomes are not inferred.`,
        },
      },
      ...taskFacts,
    ];
  }

  private primaryFocusFacts(
    tasks: BriefingTaskRow[],
    capturedAt: Date,
    period: { start: string; end: string },
  ): BriefingFact[] {
    const priorityRank: Record<string, number> = { HIGH: 0, MEDIUM: 1, LOW: 2 };
    const candidates = tasks
      .filter((task) => task.status !== TaskStatus.COMPLETED)
      .sort((left, right) => {
        const statusRank = (task: BriefingTaskRow) =>
          task.status === TaskStatus.BLOCKED
            ? 0
            : task.status === TaskStatus.WAITING
              ? 1
              : 2;
        const statusDifference = statusRank(left) - statusRank(right);
        if (statusDifference !== 0) return statusDifference;
        const priorityDifference =
          (priorityRank[left.priority || ''] ?? 3) -
          (priorityRank[right.priority || ''] ?? 3);
        if (priorityDifference !== 0) return priorityDifference;
        const leftDue = aiIsoTimestamp(left.dueDate);
        const rightDue = aiIsoTimestamp(right.dueDate);
        return (
          (leftDue ? Date.parse(leftDue) : Number.MAX_SAFE_INTEGER) -
          (rightDue ? Date.parse(rightDue) : Number.MAX_SAFE_INTEGER)
        );
      })
      .slice(0, 5);
    if (!candidates.length) return [];
    return [
      {
        id: `primary-focus-candidates-${period.start}-${period.end}`,
        sourceType: 'DERIVED_TASK_PRIORITY',
        sourceId: `primary-focus:tasks:${period.start}:${period.end}`,
        capturedAt: capturedAt.toISOString(),
        data: {
          title: 'Grounded primary-focus candidates',
          candidateTaskIds: candidates.map((task) => String(task._id)),
          candidates: candidates.map((task) => ({
            title: task.title,
            status: task.status,
            priority: task.priority,
            department: task.department,
            dueDate: aiIsoTimestamp(task.dueDate),
          })),
          derivation:
            'Ranked from open tasks by blocked/waiting status, priority, and due date. Strategic notes remain authoritative when supplied.',
        },
      },
    ];
  }

  private operationalSummaryFacts(
    tasks: BriefingTaskRow[],
    meetingFacts: BriefingFact[],
    capturedAt: Date,
    period: { start: string; end: string },
  ): BriefingFact[] {
    const overdue = tasks.filter((task) => {
      const dueDate = aiIsoTimestamp(task.dueDate);
      return (
        task.status !== TaskStatus.COMPLETED &&
        !!dueDate &&
        Date.parse(dueDate) < capturedAt.getTime()
      );
    }).length;
    const counts = Object.fromEntries(
      Object.values(TaskStatus).map((status) => [
        status,
        tasks.filter((task) => task.status === status).length,
      ]),
    );
    if (!tasks.length && !meetingFacts.length) return [];
    return [
      {
        id: `operational-summary-${period.start}-${period.end}`,
        sourceType: 'DERIVED_OPERATIONAL_METRIC',
        sourceId: `operations:${period.start}:${period.end}`,
        capturedAt: capturedAt.toISOString(),
        data: {
          title: 'Task and meeting operational status',
          totalTasks: tasks.length,
          taskStatusCounts: counts,
          overdueTasks: overdue,
          blockedTasks: counts[TaskStatus.BLOCKED],
          waitingTasks: counts[TaskStatus.WAITING],
          completedTasks: counts[TaskStatus.COMPLETED],
          meetingsInPeriod: meetingFacts.length,
          derivation:
            'Calculated only from organization tasks and meetings included in this briefing snapshot.',
        },
      },
    ];
  }

  private agentActivitySummaryFacts(
    activities: Array<Record<string, unknown>>,
    capturedAt: Date,
    period: { start: string; end: string },
  ): BriefingFact[] {
    const grouped = new Map<string, Array<Record<string, unknown>>>();
    for (const activity of activities) {
      const key = String(
        activity.agentId ||
          activity.agentType ||
          activity.agentName ||
          'unknown',
      );
      grouped.set(key, [...(grouped.get(key) || []), activity]);
    }
    return [...grouped.entries()].map(([key, rows]) => {
      const latest = [...rows].sort((left, right) => {
        const leftAt = aiIsoTimestamp(left.completedAt || left.startedAt);
        const rightAt = aiIsoTimestamp(right.completedAt || right.startedAt);
        return (
          (rightAt ? Date.parse(rightAt) : 0) -
          (leftAt ? Date.parse(leftAt) : 0)
        );
      })[0];
      return {
        id: `agent-activity-summary-${key}-${period.start}-${period.end}`,
        sourceType: 'DERIVED_AGENT_ACTIVITY',
        sourceId: `agent-activity:${key}:${period.start}:${period.end}`,
        capturedAt: capturedAt.toISOString(),
        data: {
          title: `${String(latest.agentName || latest.agentType || 'AI agent')} activity`,
          agentId: latest.agentId,
          agentName: latest.agentName,
          agentType: latest.agentType,
          totalOperations: rows.length,
          successfulOperations: rows.filter((row) => row.status === 'SUCCEEDED')
            .length,
          failedOperations: rows.filter((row) => row.status === 'FAILED')
            .length,
          latestOperationType: latest.operationType,
          latestStatus: latest.status,
          latestActivityAt: aiIsoTimestamp(
            latest.completedAt || latest.startedAt,
          ),
          derivation:
            'Aggregated from persisted AI agent activity in the briefing period; no activity is fabricated for inactive agents.',
        },
      };
    });
  }

  private teamChallengeTaskFacts(
    type: ExecutiveBriefingType,
    tasks: BriefingTaskRow[],
    capturedAt: Date,
    periodEnd: Date,
    nextDayEnd: Date,
    period: { start: string; end: string },
  ): BriefingFact[] {
    if (type !== ExecutiveBriefingType.TEAM_CHALLENGES || !tasks.length) {
      return [];
    }
    const completed = tasks.filter((task) => {
      const completedAt = aiIsoTimestamp(task.completedAt || task.updatedAt);
      return (
        task.status === TaskStatus.COMPLETED &&
        !!completedAt &&
        Date.parse(completedAt) >= Date.parse(period.start) &&
        Date.parse(completedAt) < periodEnd.getTime()
      );
    });
    const nextDay = tasks.filter((task) => {
      const dueDate = aiIsoTimestamp(task.dueDate);
      return (
        task.status !== TaskStatus.COMPLETED &&
        !!dueDate &&
        Date.parse(dueDate) >= periodEnd.getTime() &&
        Date.parse(dueDate) < nextDayEnd.getTime()
      );
    });
    const risks = tasks.filter((task) => {
      if (task.status === TaskStatus.COMPLETED) return false;
      const dueDate = aiIsoTimestamp(task.dueDate);
      return (
        task.status === TaskStatus.BLOCKED ||
        task.status === TaskStatus.WAITING ||
        (task.priority === 'HIGH' &&
          !!dueDate &&
          Date.parse(dueDate) < capturedAt.getTime())
      );
    });
    const blockers = tasks.filter(
      (task) =>
        task.status === TaskStatus.BLOCKED ||
        task.status === TaskStatus.WAITING ||
        task.dependencies?.some((dependency) => !dependency.isComplete),
    );
    const departmentRows = new Map<string, BriefingTaskRow[]>();
    for (const task of tasks) {
      const department = task.department || TaskDepartment.OTHER;
      departmentRows.set(department, [
        ...(departmentRows.get(department) || []),
        task,
      ]);
    }
    const accountability = [...departmentRows.entries()].map(
      ([department, rows]) => {
        const done = rows.filter(
          (task) => task.status === TaskStatus.COMPLETED,
        ).length;
        const overdue = rows.filter((task) => {
          const dueDate = aiIsoTimestamp(task.dueDate);
          return (
            task.status !== TaskStatus.COMPLETED &&
            !!dueDate &&
            Date.parse(dueDate) < capturedAt.getTime()
          );
        }).length;
        return {
          department,
          totalTasks: rows.length,
          completedTasks: done,
          openTasks: rows.length - done,
          blockedOrWaitingTasks: rows.filter(
            (task) =>
              task.status === TaskStatus.BLOCKED ||
              task.status === TaskStatus.WAITING,
          ).length,
          overdueTasks: overdue,
          completionRatePercent: Number(
            ((done / rows.length) * 100).toFixed(2),
          ),
        };
      },
    );
    const facts: BriefingFact[] = [];
    const add = (key: string, title: string, data: Record<string, unknown>) => {
      facts.push({
        id: `team-challenge-${key}-${period.start}-${period.end}`,
        sourceType: 'DERIVED_TEAM_CHALLENGE',
        sourceId: `team-challenge:${key}:${period.start}:${period.end}`,
        capturedAt: capturedAt.toISOString(),
        data: { title, ...data },
      });
    };
    if (completed.length) {
      add('completed-milestones', 'Completed task milestones', {
        completedCount: completed.length,
        milestones: this.taskCandidates(completed),
        scope:
          'Completed organization tasks only; product releases, inventory events, and SLA attainment are not inferred.',
      });
    }
    if (nextDay.length) {
      add('next-day-decisions', 'Next-day task decision candidates', {
        candidateCount: nextDay.length,
        candidates: this.taskCandidates(nextDay),
        scope:
          'Open tasks due in the next local calendar day; these are recommendations, not executable decisions unless linked to a proposal.',
      });
    }
    if (risks.length) {
      add('key-risks', 'Task risks and red flags', {
        riskCount: risks.length,
        risks: this.taskCandidates(risks),
      });
    }
    if (blockers.length) {
      add('strategic-blockers', 'Task blockers and dependencies', {
        blockerCount: blockers.length,
        blockers: blockers.slice(0, 20).map((task) => ({
          ...this.taskCandidate(task),
          incompleteDependencies: (task.dependencies || [])
            .filter((dependency) => !dependency.isComplete)
            .map((dependency) => dependency.title)
            .filter(Boolean)
            .slice(0, 10),
        })),
      });
    }
    add('priority-alignment', 'Current task priority alignment', {
      highPriorityTasks: tasks.filter(
        (task) =>
          task.priority === 'HIGH' && task.status !== TaskStatus.COMPLETED,
      ).length,
      departments: accountability.map((row) => ({
        department: row.department,
        openTasks: row.openTasks,
        blockedOrWaitingTasks: row.blockedOrWaitingTasks,
      })),
      scope:
        'Current priority state only; historical priority movement is not inferred without change-audit records.',
    });
    add('team-accountability', 'Department task accountability', {
      departments: accountability,
      scope:
        'Task throughput by department; this is not employee performance scoring.',
    });
    if (risks.length || blockers.length) {
      add('escalations', 'Task escalation candidates', {
        candidates: this.taskCandidates([
          ...new Map(
            [...risks, ...blockers].map((task) => [task._id, task]),
          ).values(),
        ]),
        scope:
          'Grounded task escalation candidates; response-time promises are not inferred.',
      });
    }
    return facts;
  }

  private weeklyReviewTaskFacts(
    type: ExecutiveBriefingType,
    tasks: BriefingTaskRow[],
    capturedAt: Date,
    period: { start: string; end: string },
  ): BriefingFact[] {
    if (type !== ExecutiveBriefingType.WEEKLY_REVIEW || !tasks.length) {
      return [];
    }
    const completed = tasks.filter(
      (task) => task.status === TaskStatus.COMPLETED,
    );
    const blocked = tasks.filter(
      (task) =>
        task.status === TaskStatus.BLOCKED ||
        task.status === TaskStatus.WAITING,
    );
    const overdue = tasks.filter((task) => {
      const dueDate = aiIsoTimestamp(task.dueDate);
      return (
        task.status !== TaskStatus.COMPLETED &&
        !!dueDate &&
        Date.parse(dueDate) < capturedAt.getTime()
      );
    });
    const onTrack = tasks.filter((task) => {
      if (
        task.status === TaskStatus.COMPLETED ||
        task.status === TaskStatus.BLOCKED ||
        task.status === TaskStatus.WAITING
      ) {
        return false;
      }
      const dueDate = aiIsoTimestamp(task.dueDate);
      return !dueDate || Date.parse(dueDate) >= capturedAt.getTime();
    });
    const finishedOrDue = completed.length + overdue.length;
    const deliveryRate = finishedOrDue
      ? Number(((completed.length / finishedOrDue) * 100).toFixed(2))
      : null;
    const highPriorityOpen = tasks.filter(
      (task) =>
        task.priority === 'HIGH' && task.status !== TaskStatus.COMPLETED,
    );
    return [
      {
        id: `weekly-executive-signals-${period.start}-${period.end}`,
        sourceType: 'DERIVED_WEEKLY_EXECUTIVE_SIGNAL',
        sourceId: `weekly:executive:${period.start}:${period.end}`,
        capturedAt: capturedAt.toISOString(),
        data: {
          title: 'Weekly grounded executive signals',
          completedTaskWins: completed.length,
          taskRisks: new Set([...blocked, ...overdue].map((task) => task._id))
            .size,
          highPriorityOpenTasks: highPriorityOpen.length,
          wins: this.taskCandidates(completed),
          risks: this.taskCandidates([
            ...new Map(
              [...blocked, ...overdue].map((task) => [task._id, task]),
            ).values(),
          ]),
          scope:
            'Executive task signals only. Overall narrative and trajectory must also consider CRM, customer, support, proposal, ROI, and strategic-note facts.',
        },
      },
      {
        id: `weekly-delivery-summary-${period.start}-${period.end}`,
        sourceType: 'DERIVED_DELIVERY_METRIC',
        sourceId: `weekly:delivery:${period.start}:${period.end}`,
        capturedAt: capturedAt.toISOString(),
        data: {
          title: 'Weekly operational delivery and milestones',
          totalRelevantTasks: tasks.length,
          completedMilestones: completed.length,
          overdueOrMissed: overdue.length,
          blockedOrWaiting: blocked.length,
          onTrack: onTrack.length,
          deliveryRatePercent: deliveryRate,
          completed: this.taskCandidates(completed),
          blockers: this.taskCandidates(blocked),
          scope:
            'Calculated from organization tasks in the weekly snapshot; project releases and external delivery events are not inferred.',
        },
      },
    ];
  }

  private weeklyStrategicSummaryFacts(
    type: ExecutiveBriefingType,
    notes: Array<Record<string, unknown>>,
    capturedAt: Date,
    period: { start: string; end: string },
  ): BriefingFact[] {
    if (type !== ExecutiveBriefingType.WEEKLY_REVIEW || !notes.length) {
      return [];
    }
    const counts = Object.fromEntries(
      Object.values(StrategicNoteKind).map((kind) => [
        kind,
        notes.filter((note) => note.kind === kind).length,
      ]),
    );
    return [
      {
        id: `weekly-strategic-summary-${period.start}-${period.end}`,
        sourceType: 'DERIVED_STRATEGIC_NOTE_METRIC',
        sourceId: `weekly:strategy:${period.start}:${period.end}`,
        capturedAt: capturedAt.toISOString(),
        data: {
          title: 'Weekly strategic direction summary',
          totalNotes: notes.length,
          noteKindCounts: counts,
          shifts: notes
            .filter((note) =>
              [
                StrategicNoteKind.STRATEGIC_SHIFT,
                StrategicNoteKind.PIVOT,
              ].includes(note.kind as StrategicNoteKind),
            )
            .slice(0, 20)
            .map((note) => ({
              title: note.title,
              kind: note.kind,
              text: boundedAiText(note.content, 1_000),
            })),
          blockers: notes
            .filter((note) => note.kind === StrategicNoteKind.BLOCKER)
            .slice(0, 20)
            .map((note) => ({
              title: note.title,
              text: boundedAiText(note.content, 1_000),
            })),
          scope:
            'Based only on persisted CEO strategic notes applicable to the weekly review.',
        },
      },
    ];
  }

  private taskCandidates(tasks: BriefingTaskRow[]) {
    return tasks.slice(0, 20).map((task) => this.taskCandidate(task));
  }

  private taskCandidate(task: BriefingTaskRow) {
    return {
      taskId: String(task._id),
      title: task.title,
      department: task.department,
      priority: task.priority,
      status: task.status,
      dueDate: aiIsoTimestamp(task.dueDate),
      assignedToUserId: task.assignedToUserId,
    };
  }

  private domainProgressGroup(items: BriefingFact[]): BriefingFactGroup {
    if (!items.length) {
      return {
        availability: BriefingFactAvailability.UNAVAILABLE,
        items: [],
      };
    }
    return {
      // These groups intentionally remain partial: tasks and synchronized CRM
      // leads do not prove complete campaign, asset, or brand outcome coverage.
      availability: BriefingFactAvailability.PARTIAL,
      items,
    };
  }

  private stableStringify(value: unknown): string {
    if (Array.isArray(value)) {
      return `[${value.map((item) => this.stableStringify(item)).join(',')}]`;
    }
    if (value && typeof value === 'object') {
      return `{${Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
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
}
