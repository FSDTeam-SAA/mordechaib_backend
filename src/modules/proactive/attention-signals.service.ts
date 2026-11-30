import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { CustomerContactStatus } from '../../common/enums/customer-contact-status.enum';
import { CustomerLeadStatus } from '../../common/enums/customer-lead-status.enum';
import { MeetingFollowUpStatus } from '../../common/enums/meeting-follow-up-status.enum';
import { PlatformMeetingStatus } from '../../common/enums/platform-meeting-status.enum';
import {
  OPEN_SUPPORT_TICKET_STATUSES,
  SupportTicketPriority,
} from '../../common/enums/support-ticket.enum';
import { TaskPriority } from '../../common/enums/task-priority.enum';
import { TaskStatus } from '../../common/enums/task-status.enum';
import { aiAnalysisSummaryText } from '../../common/helpers/ai-analysis-summary.helper';
import {
  AiActionProposal,
  AiActionProposalStatus,
} from '../../database/schemas/ai-action-proposal.schema';
import { AiSourceAnalysis } from '../../database/schemas/ai-source-analysis.schema';
import { CrmDeal } from '../../database/schemas/crm-deal.schema';
import { CustomerContact } from '../../database/schemas/customer-contact.schema';
import { MeetingFollowUp } from '../../database/schemas/meeting-follow-up.schema';
import { PlatformMeeting } from '../../database/schemas/platform-meeting.schema';
import { SupportTicket } from '../../database/schemas/support-ticket.schema';
import { TaskItem } from '../../database/schemas/task-item.schema';
import {
  ATTENTION_URGENCIES,
  AttentionSignal,
  AttentionUrgency,
} from './attention.types';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const PER_KIND_LIMIT = 20;

/** Thresholds, in one place so the rules are easy to read and tune. */
export const ATTENTION_RULES = {
  taskDueSoonHours: 24,
  taskOverdueEscalateDays: 3,
  followUpPendingDays: 2,
  followUpEscalateDays: 7,
  proposalStaleDays: 7,
  proposalEscalateDays: 14,
  dealInactiveDays: 14,
  approvalWaitingHours: 24,
  approvalEscalateDays: 3,
  ticketAgingDays: 3,
  ticketHighPriorityHours: 24,
  meetingUpcomingHours: 24,
};

type Lean<T> = T & { _id: unknown; createdAt?: Date; updatedAt?: Date };

@Injectable()
export class AttentionSignalsService {
  constructor(
    @InjectModel(TaskItem.name) private readonly tasks: Model<TaskItem>,
    @InjectModel(MeetingFollowUp.name)
    private readonly followUps: Model<MeetingFollowUp>,
    @InjectModel(CustomerContact.name)
    private readonly contacts: Model<CustomerContact>,
    @InjectModel(CrmDeal.name) private readonly deals: Model<CrmDeal>,
    @InjectModel(AiActionProposal.name)
    private readonly proposals: Model<AiActionProposal>,
    @InjectModel(SupportTicket.name)
    private readonly tickets: Model<SupportTicket>,
    @InjectModel(PlatformMeeting.name)
    private readonly meetings: Model<PlatformMeeting>,
    @InjectModel(AiSourceAnalysis.name)
    private readonly analyses: Model<AiSourceAnalysis>,
  ) {}

  /** Every signal for the organization, most urgent and oldest first. */
  async collect(organizationId: string, now = new Date()) {
    const groups = await Promise.all([
      this.taskSignals(organizationId, now),
      this.followUpSignals(organizationId, now),
      this.proposalSignals(organizationId, now),
      this.dealSignals(organizationId, now),
      this.approvalSignals(organizationId, now),
      this.ticketSignals(organizationId, now),
      this.meetingSignals(organizationId, now),
    ]);
    return groups
      .flat()
      .sort(
        (a, b) =>
          ATTENTION_URGENCIES.indexOf(a.urgency) -
            ATTENTION_URGENCIES.indexOf(b.urgency) ||
          (b.ageDays ?? 0) - (a.ageDays ?? 0),
      );
  }

  private async taskSignals(
    organizationId: string,
    now: Date,
  ): Promise<AttentionSignal[]> {
    const open = { $nin: [TaskStatus.COMPLETED, TaskStatus.DRAFT] };
    const soon = new Date(now.getTime() + ATTENTION_RULES.taskDueSoonHours * HOUR);
    const [overdue, dueSoon] = await Promise.all([
      this.tasks
        .find({ organizationId, status: open, dueDate: { $lt: now } })
        .sort({ dueDate: 1 })
        .limit(PER_KIND_LIMIT)
        .lean()
        .exec(),
      this.tasks
        .find({ organizationId, status: open, dueDate: { $gte: now, $lte: soon } })
        .sort({ dueDate: 1 })
        .limit(PER_KIND_LIMIT)
        .lean()
        .exec(),
    ]);
    const signals: AttentionSignal[] = [];
    for (const task of overdue as Lean<TaskItem>[]) {
      const days = this.days(now, task.dueDate!);
      const escalated =
        days >= ATTENTION_RULES.taskOverdueEscalateDays ||
        task.priority === TaskPriority.HIGH;
      signals.push(
        this.signal('TASK_OVERDUE', 'TASK', task._id, {
          urgency: escalated ? 'URGENT' : 'IMPORTANT',
          stage: `${days >= ATTENTION_RULES.taskOverdueEscalateDays ? 'overdue-3d' : 'overdue'}:${task.dueDate!.toISOString().slice(0, 10)}`,
          title: `Overdue task: ${task.title}`,
          detail: `Due ${this.ago(days)}${task.priority ? `, ${task.priority.toLowerCase()} priority` : ''}${task.status === TaskStatus.BLOCKED ? ', marked blocked' : ''}.`,
          recommendedAction: task.assignedToUserId
            ? 'Check in with the assignee, then reschedule or close it.'
            : 'Assign an owner and set a realistic new due date.',
          actionUrl: `/tasks/${String(task._id)}`,
          ageDays: days,
          dueAt: task.dueDate?.toISOString(),
          facts: {
            priority: task.priority,
            status: task.status,
            department: task.department,
            assigned: Boolean(task.assignedToUserId),
          },
        }),
      );
    }
    for (const task of dueSoon as Lean<TaskItem>[]) {
      signals.push(
        this.signal('TASK_DUE_SOON', 'TASK', task._id, {
          urgency: task.priority === TaskPriority.HIGH ? 'IMPORTANT' : 'CAN_WAIT',
          stage: 'due-soon',
          title: `Due within a day: ${task.title}`,
          detail: `Due ${this.day(task.dueDate!, true)}, ${task.status.toLowerCase().replace('_', ' ')}.`,
          recommendedAction: 'Confirm it is on track or move the deadline now.',
          actionUrl: `/tasks/${String(task._id)}`,
          dueAt: task.dueDate?.toISOString(),
          facts: { priority: task.priority, status: task.status },
        }),
      );
    }
    return signals;
  }

  private async followUpSignals(organizationId: string, now: Date) {
    const before = new Date(now.getTime() - ATTENTION_RULES.followUpPendingDays * DAY);
    const items = (await this.followUps
      .find({
        organizationId,
        status: MeetingFollowUpStatus.PENDING,
        detectedAt: { $lt: before },
      })
      .sort({ detectedAt: 1 })
      .limit(PER_KIND_LIMIT)
      .lean()
      .exec()) as Lean<MeetingFollowUp>[];
    const summaries = await this.sourceSummaries(
      organizationId,
      items.map((item) => item.source),
    );
    return items.map((item) => {
      const days = this.days(now, item.detectedAt);
      const isCall = item.source.type.startsWith('CALL');
      const summary = summaries.get(`${item.source.type}:${item.source.id}`);
      return this.signal('FOLLOW_UP_PENDING', 'MEETING_FOLLOW_UP', item._id, {
        urgency: days >= ATTENTION_RULES.followUpEscalateDays ? 'URGENT' : 'IMPORTANT',
        stage: days >= ATTENTION_RULES.followUpEscalateDays ? 'pending-7d' : 'pending',
        title: `Follow-up still open from a ${isCall ? 'call' : 'meeting'} ${this.ago(days)}`,
        detail: summary
          ? `What was discussed: ${summary}`
          : 'A follow-up was promised and has not been marked done.',
        recommendedAction: 'Send the promised follow-up, or mark it done if it was handled.',
        actionUrl: '/calendar',
        ageDays: days,
        facts: { sourceType: item.source.type, sourceId: item.source.id },
      });
    });
  }

  private async proposalSignals(organizationId: string, now: Date) {
    const before = new Date(now.getTime() - ATTENTION_RULES.proposalStaleDays * DAY);
    const contacts = (await this.contacts
      .find({
        organizationId,
        status: CustomerContactStatus.ACTIVE,
        leadStatus: {
          $in: [CustomerLeadStatus.PROPOSAL, CustomerLeadStatus.NEGOTIATION],
        },
        updatedAt: { $lt: before },
      })
      .sort({ updatedAt: 1 })
      .limit(PER_KIND_LIMIT)
      .lean()
      .exec()) as Lean<CustomerContact>[];
    return contacts.map((contact) => {
      const days = this.days(now, contact.updatedAt!);
      const stage = contact.leadStatus === CustomerLeadStatus.PROPOSAL ? 'proposal' : 'negotiation';
      return this.signal('PROPOSAL_STALE', 'CONTACT', contact._id, {
        urgency: days >= ATTENTION_RULES.proposalEscalateDays ? 'URGENT' : 'IMPORTANT',
        stage: `${stage}-${days >= ATTENTION_RULES.proposalEscalateDays ? '14d' : '7d'}`,
        title: `${contact.name}${contact.company && contact.company !== contact.name ? ` (${contact.company})` : ''} has been in ${stage} for ${days} days`,
        detail: `No change on this customer in ${days} days.`,
        recommendedAction:
          stage === 'proposal'
            ? 'Follow up on the proposal: ask for a decision or the open questions.'
            : 'Re-engage on the open terms and propose a closing date.',
        actionUrl: `/contacts/${String(contact._id)}`,
        ageDays: days,
        facts: { leadStatus: contact.leadStatus, company: contact.company },
      });
    });
  }

  private async dealSignals(organizationId: string, now: Date) {
    const before = new Date(now.getTime() - ATTENTION_RULES.dealInactiveDays * DAY);
    const deals = (await this.deals
      .find({
        organizationId,
        stageCategory: 'OPEN',
        archived: { $ne: true },
        $or: [
          { closeDate: { $lt: now } },
          { providerUpdatedAt: { $lt: before } },
          { providerUpdatedAt: { $exists: false }, updatedAt: { $lt: before } },
        ],
      })
      .sort({ amount: -1 })
      .limit(PER_KIND_LIMIT)
      .lean()
      .exec()) as Lean<CrmDeal>[];
    return deals.map((deal) => {
      const lastActivity = deal.providerUpdatedAt ?? deal.updatedAt ?? now;
      const days = this.days(now, lastActivity);
      const pastClose = Boolean(deal.closeDate && deal.closeDate < now);
      const value = `${deal.currency ?? ''} ${Math.round(deal.amount ?? 0).toLocaleString('en-US')}`.trim();
      return this.signal(pastClose ? 'DEAL_PAST_CLOSE' : 'DEAL_INACTIVE', 'CRM_DEAL', deal._id, {
        urgency: pastClose ? 'URGENT' : 'IMPORTANT',
        stage: pastClose
          ? `past-close:${deal.closeDate!.toISOString().slice(0, 10)}`
          : `inactive:${lastActivity.toISOString().slice(0, 10)}`,
        title: pastClose
          ? `Deal past its close date: ${deal.name}`
          : `Deal has gone quiet: ${deal.name}`,
        detail: `${value} in stage "${deal.providerStage}". Last CRM update ${this.ago(days)}${pastClose ? `; expected to close ${this.day(deal.closeDate!)}` : ''}.`,
        recommendedAction: pastClose
          ? 'Confirm the real close date with the customer and update the deal.'
          : 'Contact the customer to restart the conversation and log the next step.',
        actionUrl: '/crm',
        ageDays: days,
        facts: {
          provider: deal.provider,
          amount: deal.amount,
          currency: deal.currency,
          stage: deal.providerStage,
          owner: deal.ownerName,
        },
      });
    });
  }

  private async approvalSignals(organizationId: string, now: Date) {
    const before = new Date(now.getTime() - ATTENTION_RULES.approvalWaitingHours * HOUR);
    const proposals = (await this.proposals
      .find({
        organizationId,
        status: {
          $in: [
            AiActionProposalStatus.PENDING,
            AiActionProposalStatus.NEEDS_CLARIFICATION,
          ],
        },
        createdAt: { $lt: before },
      })
      .sort({ createdAt: 1 })
      .limit(PER_KIND_LIMIT)
      .lean()
      .exec()) as Lean<AiActionProposal>[];
    return proposals.map((proposal) => {
      const days = this.days(now, proposal.createdAt!);
      const label =
        typeof proposal.payload?.title === 'string'
          ? proposal.payload.title
          : typeof proposal.payload?.subject === 'string'
            ? proposal.payload.subject
            : proposal.actionType.replaceAll('_', ' ').toLowerCase();
      const needsAnswer = proposal.status === AiActionProposalStatus.NEEDS_CLARIFICATION;
      return this.signal('APPROVAL_WAITING', 'AI_ACTION_PROPOSAL', proposal._id, {
        urgency: days >= ATTENTION_RULES.approvalEscalateDays ? 'IMPORTANT' : 'CAN_WAIT',
        stage: days >= ATTENTION_RULES.approvalEscalateDays ? 'waiting-3d' : 'waiting',
        title: `${needsAnswer ? 'Waiting for your answer' : 'Waiting for your approval'}: ${label}`,
        detail: `Prepared by ${proposal.proposedByAgent?.name ?? 'an AI agent'} ${this.ago(days)}.`,
        recommendedAction: needsAnswer
          ? 'Answer the open question so the work can go ahead.'
          : 'Approve or reject it.',
        actionUrl: `/call-intelligence/proposals/${String(proposal._id)}`,
        ageDays: days,
        facts: { actionType: proposal.actionType, status: proposal.status },
      });
    });
  }

  private async ticketSignals(organizationId: string, now: Date) {
    const open = { organizationId, status: { $in: OPEN_SUPPORT_TICKET_STATUSES } };
    const agingBefore = new Date(now.getTime() - ATTENTION_RULES.ticketAgingDays * DAY);
    // Urgent/high tickets are queried on their own so a backlog of old tickets
    // can never push a fresh urgent one out of the report.
    const [pressing, aging] = await Promise.all([
      this.tickets
        .find({ ...open, priority: { $in: [SupportTicketPriority.URGENT, SupportTicketPriority.HIGH] } })
        .sort({ createdAt: 1 })
        .limit(50)
        .lean()
        .exec(),
      this.tickets
        .find({ ...open, createdAt: { $lt: agingBefore } })
        .sort({ createdAt: 1 })
        .limit(50)
        .lean()
        .exec(),
    ]);
    const tickets = [
      ...new Map(
        ([...pressing, ...aging] as Lean<SupportTicket>[]).map((ticket) => [String(ticket._id), ticket]),
      ).values(),
    ];
    const signals: AttentionSignal[] = [];
    for (const ticket of tickets) {
      const ageHours = (now.getTime() - (ticket.createdAt ?? now).getTime()) / HOUR;
      const days = Math.floor(ageHours / 24);
      let urgency: AttentionUrgency | null = null;
      let stage = 'open';
      if (ticket.priority === SupportTicketPriority.URGENT) {
        urgency = 'URGENT';
      } else if (
        ticket.priority === SupportTicketPriority.HIGH &&
        ageHours >= ATTENTION_RULES.ticketHighPriorityHours
      ) {
        urgency = 'IMPORTANT';
        stage = 'high-1d';
      } else if (days >= ATTENTION_RULES.ticketAgingDays) {
        urgency = 'IMPORTANT';
        stage = 'aging-3d';
      }
      if (!urgency) continue;
      signals.push(
        this.signal('TICKET_OPEN', 'SUPPORT_TICKET', ticket._id, {
          urgency,
          stage,
          title: `${ticket.priority === SupportTicketPriority.URGENT ? 'Urgent ticket' : 'Ticket still open'}: ${ticket.subject}`,
          detail: `${ticket.ticketNumber}, ${ticket.priority.toLowerCase()} priority, opened ${this.ago(days)}, status ${ticket.status.toLowerCase().replaceAll('_', ' ')}.`,
          recommendedAction: ticket.assignedToUserId
            ? 'Check progress with the assignee and update the customer.'
            : 'Assign someone and reply to the customer with a timeline.',
          actionUrl: `/customer-support/tickets/${String(ticket._id)}`,
          ageDays: days,
          facts: { priority: ticket.priority, status: ticket.status, ticketNumber: ticket.ticketNumber },
        }),
      );
    }
    return signals
      .sort(
        (a, b) =>
          ATTENTION_URGENCIES.indexOf(a.urgency) - ATTENTION_URGENCIES.indexOf(b.urgency) ||
          (b.ageDays ?? 0) - (a.ageDays ?? 0),
      )
      .slice(0, PER_KIND_LIMIT);
  }

  private async meetingSignals(organizationId: string, now: Date) {
    const until = new Date(now.getTime() + ATTENTION_RULES.meetingUpcomingHours * HOUR);
    const meetings = (await this.meetings
      .find({
        organizationId,
        startsAt: { $gte: now, $lte: until },
        status: {
          $nin: [PlatformMeetingStatus.CANCELLED, PlatformMeetingStatus.FAILED],
        },
      })
      .sort({ startsAt: 1 })
      .limit(PER_KIND_LIMIT)
      .lean()
      .exec()) as Lean<PlatformMeeting>[];
    return meetings.map((meeting) =>
      this.signal('MEETING_UPCOMING', 'PLATFORM_MEETING', meeting._id, {
        urgency: 'CAN_WAIT',
        stage: 'upcoming',
        title: `Meeting coming up: ${meeting.title}`,
        detail: `Starts ${this.day(meeting.startsAt, true)} (UTC).`,
        recommendedAction: 'Ask Laura to prepare you: attendee history, open items, talking points.',
        actionUrl: '/calendar',
        dueAt: meeting.startsAt.toISOString(),
        facts: {},
      }),
    );
  }

  private async sourceSummaries(
    organizationId: string,
    sources: { type: string; id: string }[],
  ) {
    const out = new Map<string, string>();
    if (!sources.length) return out;
    const analyses = await this.analyses
      .find({
        organizationId,
        $or: sources.map((source) => ({
          'source.type': source.type,
          'source.id': source.id,
        })),
      })
      .select({ source: 1, summary: 1 })
      .lean()
      .exec();
    for (const analysis of analyses) {
      const text = aiAnalysisSummaryText(analysis.summary)?.split('\n')[0];
      if (text) {
        out.set(`${analysis.source.type}:${analysis.source.id}`, text.slice(0, 400));
      }
    }
    return out;
  }

  private signal(
    kind: AttentionSignal['kind'],
    entityType: string,
    id: unknown,
    rest: Omit<AttentionSignal, 'id' | 'kind' | 'entityType' | 'entityId'>,
  ): AttentionSignal {
    const entityId = String(id);
    return { id: `${kind}:${entityId}`, kind, entityType, entityId, ...rest };
  }

  private days(now: Date, then: Date) {
    return Math.max(0, Math.floor((now.getTime() - new Date(then).getTime()) / DAY));
  }

  /** "Nov 25" (or "Nov 25, 3:00 PM"), UTC: signals are shared by users in different timezones. */
  private day(value: Date, withTime = false) {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      month: 'short',
      day: 'numeric',
      ...(withTime ? { hour: 'numeric', minute: '2-digit' } : {}),
    }).format(new Date(value));
  }

  private ago(days: number) {
    if (days <= 0) return 'today';
    if (days === 1) return '1 day ago';
    return `${days} days ago`;
  }
}
