import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Organization } from '../../database/schemas/organization.schema';
import { AiServiceClient } from '../ai-integration/ai-service.client';
import { AttentionSignalsService } from './attention-signals.service';
import {
  ATTENTION_URGENCIES,
  AttentionItem,
  AttentionReport,
  AttentionSignal,
  AttentionUrgency,
} from './attention.types';

const MAX_REPORT_ITEMS = 25;
const MAX_SIGNALS_TO_AI = 60;

type AiAttentionResponse = {
  summary?: unknown;
  items?: unknown;
};

/**
 * Turns the deterministic signals into Laura's "what needs your attention"
 * report. The AI service (`POST /api/v1/ai/attention/assess`) may re-rank,
 * merge and word the items; it can only refer to signals it was given, and
 * anything it leaves out or gets wrong falls back to the deterministic text.
 */
@Injectable()
export class AttentionService {
  private readonly logger = new Logger(AttentionService.name);

  constructor(
    private readonly signals: AttentionSignalsService,
    private readonly ai: AiServiceClient,
    private readonly config: ConfigService,
    @InjectModel(Organization.name)
    private readonly organizations: Model<Organization>,
  ) {}

  async report(
    organizationId: string,
    requester: { name?: string; timezone?: string } = {},
    options: { useAi?: boolean; now?: Date } = {},
  ): Promise<AttentionReport> {
    const now = options.now ?? new Date();
    const signals = await this.signals.collect(organizationId, now);
    if (!signals.length) {
      return {
        generatedAt: now.toISOString(),
        summary: 'Nothing needs your attention right now: no overdue work, open follow-ups, stalled deals or waiting approvals.',
        items: [],
        counts: { URGENT: 0, IMPORTANT: 0, CAN_WAIT: 0 },
        aiAssessed: false,
      };
    }
    if (options.useAi !== false) {
      try {
        return await this.aiReport(organizationId, requester, signals, now);
      } catch (error) {
        this.logger.warn(
          `AI attention assessment unavailable, using rules: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return this.fallbackReport(signals, now);
  }

  /** The raw signals (used by the hourly monitor, which needs no wording). */
  collect(organizationId: string, now = new Date()) {
    return this.signals.collect(organizationId, now);
  }

  fallbackItem(signal: AttentionSignal): AttentionItem {
    return {
      signalId: signal.id,
      kind: signal.kind,
      urgency: signal.urgency,
      headline: signal.title.slice(0, 200),
      why: signal.detail.slice(0, 600),
      recommendedAction: signal.recommendedAction.slice(0, 400),
      actionUrl: signal.actionUrl,
      entityType: signal.entityType,
      entityId: signal.entityId,
      stage: signal.stage,
    };
  }

  private fallbackReport(signals: AttentionSignal[], now: Date): AttentionReport {
    const items = signals.slice(0, MAX_REPORT_ITEMS).map((s) => this.fallbackItem(s));
    const counts = this.counts(items);
    const pressing = counts.URGENT + counts.IMPORTANT;
    return {
      generatedAt: now.toISOString(),
      summary: pressing
        ? `${pressing} ${pressing === 1 ? 'thing needs' : 'things need'} your attention: ${counts.URGENT} urgent and ${counts.IMPORTANT} important.`
        : 'Nothing urgent right now; a few items can wait.',
      items,
      counts,
      aiAssessed: false,
    };
  }

  private async aiReport(
    organizationId: string,
    requester: { name?: string; timezone?: string },
    signals: AttentionSignal[],
    now: Date,
  ): Promise<AttentionReport> {
    const organization = await this.organizations
      .findById(organizationId, { name: 1, timezone: 1, industry: 1 })
      .lean()
      .exec();
    const sent = signals.slice(0, MAX_SIGNALS_TO_AI);
    const response = await this.ai.request<AiAttentionResponse>(
      '/api/v1/ai/attention/assess',
      {
        schemaVersion: '1.0',
        organizationId,
        organization: {
          name: organization?.name,
          industry: organization?.industry,
        },
        requester: { name: requester.name },
        timezone: requester.timezone || organization?.timezone || 'UTC',
        now: now.toISOString(),
        signals: sent.map((signal) => ({
          id: signal.id,
          kind: signal.kind,
          urgency: signal.urgency,
          title: signal.title.slice(0, 500),
          detail: signal.detail.slice(0, 2_000),
          recommendedAction: signal.recommendedAction.slice(0, 1_000),
          ageDays: signal.ageDays,
          dueAt: signal.dueAt,
          facts: signal.facts,
        })),
      },
      {
        timeoutMs: this.config.get<number>('aiService.attentionTimeoutMs', 30_000),
      },
    );
    const byId = new Map(sent.map((signal) => [signal.id, signal]));
    const items: AttentionItem[] = [];
    const used = new Set<string>();
    for (const raw of Array.isArray(response?.items) ? response.items : []) {
      const item = this.validItem(raw, byId);
      if (!item || used.has(item.signalId)) continue;
      used.add(item.signalId);
      items.push(item);
    }
    // Never lose a signal the AI skipped: append it with the rule-based text.
    for (const signal of sent) {
      if (!used.has(signal.id)) items.push(this.fallbackItem(signal));
    }
    items.sort(
      (a, b) =>
        ATTENTION_URGENCIES.indexOf(a.urgency) - ATTENTION_URGENCIES.indexOf(b.urgency),
    );
    const bounded = items.slice(0, MAX_REPORT_ITEMS);
    const summary =
      typeof response?.summary === 'string' && response.summary.trim()
        ? response.summary.trim().slice(0, 1_000)
        : this.fallbackReport(signals, now).summary;
    return {
      generatedAt: now.toISOString(),
      summary,
      items: bounded,
      counts: this.counts(bounded),
      aiAssessed: true,
    };
  }

  private validItem(
    raw: unknown,
    byId: Map<string, AttentionSignal>,
  ): AttentionItem | null {
    if (!raw || typeof raw !== 'object') return null;
    const value = raw as Record<string, unknown>;
    const signal =
      typeof value.signalId === 'string' ? byId.get(value.signalId) : undefined;
    if (!signal) return null;
    const fallback = this.fallbackItem(signal);
    const text = (input: unknown, max: number, otherwise: string) =>
      typeof input === 'string' && input.trim() ? input.trim().slice(0, max) : otherwise;
    const urgency = ATTENTION_URGENCIES.includes(value.urgency as AttentionUrgency)
      ? (value.urgency as AttentionUrgency)
      : signal.urgency;
    return {
      ...fallback,
      urgency,
      headline: text(value.headline, 200, fallback.headline),
      why: text(value.why, 600, fallback.why),
      recommendedAction: text(value.recommendedAction, 400, fallback.recommendedAction),
    };
  }

  private counts(items: AttentionItem[]) {
    const counts: Record<AttentionUrgency, number> = { URGENT: 0, IMPORTANT: 0, CAN_WAIT: 0 };
    for (const item of items) counts[item.urgency] += 1;
    return counts;
  }
}
