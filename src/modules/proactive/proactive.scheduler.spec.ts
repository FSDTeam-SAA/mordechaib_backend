import { ConfigService } from '@nestjs/config';
import { Model } from 'mongoose';
import { Organization } from '../../database/schemas/organization.schema';
import { User } from '../../database/schemas/user.schema';
import { NotificationsService } from '../notifications/notifications.service';
import { AttentionService } from './attention.service';
import { AttentionSignal } from './attention.types';
import { DailyBriefingService } from './daily-briefing.service';
import { ProactiveScheduler } from './proactive.scheduler';

const signal = (n: number): AttentionSignal => ({
  id: `TASK_OVERDUE:t${n}`,
  kind: 'TASK_OVERDUE',
  urgency: 'IMPORTANT',
  entityType: 'TASK',
  entityId: `t${n}`,
  title: `Task ${n}`,
  detail: 'Late.',
  stage: 'overdue:2026-11-20',
  recommendedAction: 'Reschedule.',
  facts: {},
});

describe('ProactiveScheduler attention monitor', () => {
  it('skips items already announced so newer ones are not starved', async () => {
    const signals = Array.from({ length: 15 }, (_, i) => signal(i));
    const attention = {
      collect: jest.fn().mockResolvedValue(signals),
      fallbackItem: (s: AttentionSignal) => ({
        signalId: s.id,
        kind: s.kind,
        urgency: s.urgency,
        headline: s.title,
        why: s.detail,
        recommendedAction: s.recommendedAction,
        entityType: s.entityType,
        entityId: s.entityId,
        stage: s.stage,
      }),
    };
    // The first 10 items were announced in an earlier run.
    const notifications = {
      notifyAttention: jest.fn(async (_user, notice: { entityId: string }) =>
        Number(notice.entityId.slice(1)) >= 10,
      ),
    };
    const users = {
      find: () => ({
        select: () => ({
          lean: () => ({
            exec: async () => [
              { _id: 'u1', organizationId: 'org-1', email: 'o@x.test', firstName: 'O', lastName: 'W' },
            ],
          }),
        }),
      }),
    };
    const scheduler = new ProactiveScheduler(
      {} as DailyBriefingService,
      attention as unknown as AttentionService,
      notifications as unknown as NotificationsService,
      { get: (_k: string, d: unknown) => d } as unknown as ConfigService,
      {} as Model<Organization>,
      users as unknown as Model<User>,
    );

    const sent = await scheduler.monitorOrganization('org-1');

    expect(sent).toBe(5);
    expect(notifications.notifyAttention).toHaveBeenCalledTimes(15);
  });
});
