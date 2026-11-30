/**
 * Laura's proactive monitor: things in the organization that need the owner's
 * attention, found deterministically from Noltra's own data.
 */

export type AttentionUrgency = 'URGENT' | 'IMPORTANT' | 'CAN_WAIT';

export const ATTENTION_URGENCIES: AttentionUrgency[] = [
  'URGENT',
  'IMPORTANT',
  'CAN_WAIT',
];

export type AttentionKind =
  | 'TASK_OVERDUE'
  | 'TASK_DUE_SOON'
  | 'FOLLOW_UP_PENDING'
  | 'PROPOSAL_STALE'
  | 'DEAL_INACTIVE'
  | 'DEAL_PAST_CLOSE'
  | 'APPROVAL_WAITING'
  | 'TICKET_OPEN'
  | 'MEETING_UPCOMING';

export type AttentionSignal = {
  /** Stable per item: `${kind}:${entityId}`. */
  id: string;
  kind: AttentionKind;
  urgency: AttentionUrgency;
  entityType: string;
  entityId: string;
  title: string;
  detail: string;
  /**
   * Escalation step (e.g. `overdue`, `overdue-3d`). A notification is sent once
   * per item and stage, so an item is announced again only when it escalates.
   */
  stage: string;
  recommendedAction: string;
  actionUrl?: string;
  ageDays?: number;
  dueAt?: string;
  facts: Record<string, unknown>;
};

export type AttentionItem = {
  signalId: string;
  kind: AttentionKind;
  urgency: AttentionUrgency;
  headline: string;
  why: string;
  recommendedAction: string;
  actionUrl?: string;
  entityType: string;
  entityId: string;
  stage: string;
};

export type AttentionReport = {
  generatedAt: string;
  /** "Good morning ... five things need your attention" (AI or fallback). */
  summary: string;
  items: AttentionItem[];
  counts: Record<AttentionUrgency, number>;
  /** True when the AI ranked/wrote the items, false for the fallback. */
  aiAssessed: boolean;
};
