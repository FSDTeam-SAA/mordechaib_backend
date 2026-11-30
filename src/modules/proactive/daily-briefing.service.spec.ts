import { ConfigService } from '@nestjs/config';
import { Model } from 'mongoose';
import { DailyBriefingDelivery } from '../../database/schemas/daily-briefing-delivery.schema';
import { ExecutiveBriefing } from '../../database/schemas/executive-briefing.schema';
import { Organization } from '../../database/schemas/organization.schema';
import { User } from '../../database/schemas/user.schema';
import { ExecutiveBriefingsService } from '../chief-of-staff/executive-briefings.service';
import { NotificationsService } from '../notifications/notifications.service';
import { SettingsService } from '../settings/settings.service';
import { AttentionService } from './attention.service';
import { BriefingPdfService } from './briefing-pdf.service';
import { DailyBriefingService } from './daily-briefing.service';

describe('DailyBriefingService', () => {
  const service = new DailyBriefingService(
    {} as Model<DailyBriefingDelivery>,
    {} as Model<ExecutiveBriefing>,
    {} as Model<User>,
    {} as Model<Organization>,
    {} as ExecutiveBriefingsService,
    {} as NotificationsService,
    {} as SettingsService,
    {} as AttentionService,
    new BriefingPdfService(),
    { get: (_k: string, d: unknown) => d } as unknown as ConfigService,
  );

  it('reads the local hour in the user timezone', () => {
    const instant = new Date('2026-11-30T02:30:00.000Z');
    expect(service.localHour(instant, 'Asia/Dhaka')).toBe(8);
    expect(service.localHour(instant, 'UTC')).toBe(2);
  });

  it('leads the morning email with what needs attention and escapes HTML', () => {
    const email = service.composeEmail(
      'Mordy',
      'Monday, November 30, 2026',
      {
        generatedAt: '2026-11-30T02:30:00.000Z',
        summary: 'Two things need you today.',
        counts: { URGENT: 1, IMPORTANT: 1, CAN_WAIT: 1 },
        aiAssessed: true,
        items: [
          { signalId: 'a', kind: 'DEAL_PAST_CLOSE', urgency: 'URGENT', headline: 'Acme <deal> past close', why: 'Closed date passed.', recommendedAction: 'Call Acme.', entityType: 'CRM_DEAL', entityId: 'd1', stage: 'past-close' },
          { signalId: 'b', kind: 'TASK_OVERDUE', urgency: 'IMPORTANT', headline: 'Send quote', why: 'Late.', recommendedAction: 'Send it.', entityType: 'TASK', entityId: 't1', stage: 'overdue' },
          { signalId: 'c', kind: 'MEETING_UPCOMING', urgency: 'CAN_WAIT', headline: 'Board call', why: 'Tomorrow.', recommendedAction: 'Prepare.', entityType: 'PLATFORM_MEETING', entityId: 'm1', stage: 'upcoming' },
        ],
      },
      { summary: 'Pipeline is steady.', headlineMetrics: [{ label: 'Open deals', value: 7 }] },
    );

    expect(email.subject).toBe('Good morning Mordy: 2 things need your attention today');
    expect(email.text).toContain('Urgent:\n- Acme <deal> past close');
    expect(email.html).toContain('Acme &lt;deal&gt; past close');
    expect(email.html).not.toContain('<deal>');
    expect(email.text).toContain('Briefing summary:\nPipeline is steady.');
    expect(email.text).toContain('- Open deals: 7');
  });

  it('still sends a useful email when the AI briefing failed', () => {
    const email = service.composeEmail('Mordy', 'Monday', null, null);
    expect(email.subject).toBe('Good morning Mordy: your briefing for Monday');
    expect(email.text).toContain('could not be prepared this morning');
  });

  it('renders the briefing PDF', async () => {
    const pdf = await new BriefingPdfService().render({
      dateLabel: 'Monday',
      timezone: 'UTC',
      content: { summary: 'Steady week.', sections: [{ title: 'Focus', items: [{ label: 'Close Acme' }] }] },
    });
    expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
  });
});
