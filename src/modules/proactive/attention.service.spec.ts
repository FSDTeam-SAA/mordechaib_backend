import { ConfigService } from '@nestjs/config';
import { Model } from 'mongoose';
import { Organization } from '../../database/schemas/organization.schema';
import { AiServiceClient } from '../ai-integration/ai-service.client';
import { AttentionSignalsService } from './attention-signals.service';
import { AttentionService } from './attention.service';
import { AttentionSignal } from './attention.types';

function signal(overrides: Partial<AttentionSignal>): AttentionSignal {
  return {
    id: 'TASK_OVERDUE:t1',
    kind: 'TASK_OVERDUE',
    urgency: 'IMPORTANT',
    entityType: 'TASK',
    entityId: 't1',
    title: 'Overdue task: Send quote',
    detail: 'Due 2 days ago.',
    stage: 'overdue',
    recommendedAction: 'Reschedule it.',
    facts: {},
    ...overrides,
  };
}

describe('AttentionService', () => {
  const signals = { collect: jest.fn() };
  const ai = { request: jest.fn() };
  const config = { get: jest.fn((_key: string, fallback: unknown) => fallback) };
  const organizations = {
    findById: jest.fn(() => ({
      lean: () => ({ exec: async () => ({ name: 'Acme', timezone: 'UTC' }) }),
    })),
  };
  let service: AttentionService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new AttentionService(
      signals as unknown as AttentionSignalsService,
      ai as unknown as AiServiceClient,
      config as unknown as ConfigService,
      organizations as unknown as Model<Organization>,
    );
  });

  it('keeps only AI items that cite a supplied signal and never drops a signal', async () => {
    signals.collect.mockResolvedValue([
      signal({}),
      signal({ id: 'DEAL_PAST_CLOSE:d1', kind: 'DEAL_PAST_CLOSE', urgency: 'URGENT', entityId: 'd1', title: 'Deal past close: Acme' }),
    ]);
    ai.request.mockResolvedValue({
      summary: 'Good morning. Two things need you today.',
      items: [
        { signalId: 'TASK_OVERDUE:t1', urgency: 'URGENT', headline: 'Send the Acme quote today', why: 'It is 2 days late.', recommendedAction: 'Send it.' },
        { signalId: 'INVENTED:x', urgency: 'URGENT', headline: 'Made up', why: '', recommendedAction: '' },
      ],
    });

    const report = await service.report('org-1', { name: 'Mordy' });

    expect(report.aiAssessed).toBe(true);
    expect(report.summary).toBe('Good morning. Two things need you today.');
    expect(report.items.map((item) => item.signalId)).toEqual([
      'TASK_OVERDUE:t1',
      'DEAL_PAST_CLOSE:d1',
    ]);
    expect(report.items[0]).toMatchObject({ urgency: 'URGENT', headline: 'Send the Acme quote today' });
    // The skipped signal keeps the rule-based wording.
    expect(report.items[1]).toMatchObject({ urgency: 'URGENT', headline: 'Deal past close: Acme' });
    expect(report.counts).toEqual({ URGENT: 2, IMPORTANT: 0, CAN_WAIT: 0 });
  });

  it('falls back to the rules when the AI service is unavailable', async () => {
    signals.collect.mockResolvedValue([signal({})]);
    ai.request.mockRejectedValue(new Error('AI down'));

    const report = await service.report('org-1');

    expect(report.aiAssessed).toBe(false);
    expect(report.items).toHaveLength(1);
    expect(report.summary).toContain('1 thing needs your attention');
  });

  it('says so when nothing needs attention, without calling the AI', async () => {
    signals.collect.mockResolvedValue([]);
    const report = await service.report('org-1');
    expect(report.items).toEqual([]);
    expect(ai.request).not.toHaveBeenCalled();
  });
});
