import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model } from 'mongoose';
import { ExecutiveBriefingStatus, ExecutiveBriefingType } from '../../common/enums/executive-briefing.enum';
import { OrganizationStatus } from '../../common/enums/organization-status.enum';
import { UserRole } from '../../common/enums/user-role.enum';
import { UserStatus } from '../../common/enums/user-status.enum';
import { localDateKey } from '../../common/helpers/local-date-range.helper';
import {
  DailyBriefingDelivery,
  DailyBriefingDeliveryStatus,
} from '../../database/schemas/daily-briefing-delivery.schema';
import { ExecutiveBriefing } from '../../database/schemas/executive-briefing.schema';
import { Organization } from '../../database/schemas/organization.schema';
import { User } from '../../database/schemas/user.schema';
import { ExecutiveBriefingsService } from '../chief-of-staff/executive-briefings.service';
import { NotificationsService } from '../notifications/notifications.service';
import { SettingsService } from '../settings/settings.service';
import { AttentionService } from './attention.service';
import { AttentionReport } from './attention.types';
import { BriefingPdfService } from './briefing-pdf.service';

type LeanUser = User & { _id: unknown };
type LeanDelivery = DailyBriefingDelivery & { _id: unknown; createdAt?: Date };

const MAX_GENERATION_ATTEMPTS = 3;
/** After this long without a READY briefing, the email goes out without it. */
const WAIT_FOR_BRIEFING_MS = 2 * 3_600_000;
const PENDING_WINDOW_MS = 18 * 3_600_000;
const USER_BATCH = 200;

/**
 * Laura's morning routine: at the configured local hour, generate each
 * owner's/admin's TODAY briefing, then email it (with a PDF and the
 * "needs your attention" list) and post it to the notification center.
 */
@Injectable()
export class DailyBriefingService {
  private readonly logger = new Logger(DailyBriefingService.name);

  constructor(
    @InjectModel(DailyBriefingDelivery.name)
    private readonly deliveries: Model<DailyBriefingDelivery>,
    @InjectModel(ExecutiveBriefing.name)
    private readonly briefings: Model<ExecutiveBriefing>,
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Organization.name)
    private readonly organizations: Model<Organization>,
    private readonly executiveBriefings: ExecutiveBriefingsService,
    private readonly notifications: NotificationsService,
    private readonly settings: SettingsService,
    private readonly attention: AttentionService,
    private readonly pdf: BriefingPdfService,
    private readonly config: ConfigService,
  ) {}

  get enabled() {
    return this.config.get<boolean>('proactive.enabled', true);
  }

  /** Request today's briefing for every owner/admin whose local hour has come. */
  async requestDue(now = new Date()) {
    const hour = this.config.get<number>('proactive.dailyBriefingHour', 8);
    let afterId: unknown;
    for (;;) {
      const users = (await this.users
        .find({
          status: UserStatus.ACTIVE,
          role: { $in: [UserRole.OWNER, UserRole.ADMIN] },
          ...(afterId ? { _id: { $gt: afterId } } : {}),
        })
        .select({ organizationId: 1, timezone: 1, firstName: 1, lastName: 1, email: 1, role: 1 })
        .sort({ _id: 1 })
        .limit(USER_BATCH)
        .lean()
        .exec()) as LeanUser[];
      if (!users.length) break;
      afterId = users.at(-1)!._id;
      const organizations = await this.activeOrganizations(users.map((u) => u.organizationId));
      const results = await Promise.allSettled(
        users.map(async (user) => {
          const organization = organizations.get(user.organizationId);
          if (!organization) return;
          const timezone = this.timezone(user.timezone, organization.timezone);
          if (this.localHour(now, timezone) !== hour) return;
          const preferences = await this.settings.getNotifications(String(user._id));
          if (!preferences.dailyBriefings) return;
          await this.request(user, timezone, now);
        }),
      );
      for (const result of results) {
        if (result.status === 'rejected') {
          this.logger.warn(`Daily briefing request failed: ${this.message(result.reason)}`);
        }
      }
      if (users.length < USER_BATCH) break;
    }
  }

  /** Deliver every requested briefing that is ready (or has waited too long). */
  async deliverPending(now = new Date()) {
    const pending = (await this.deliveries
      .find({
        status: DailyBriefingDeliveryStatus.REQUESTED,
        createdAt: { $gte: new Date(now.getTime() - PENDING_WINDOW_MS) },
      })
      .sort({ createdAt: 1 })
      .limit(500)
      .lean()
      .exec()) as LeanDelivery[];
    // Bounded concurrency, and one attention report per organization per run.
    const reports = new Map<string, Promise<AttentionReport | null>>();
    for (let start = 0; start < pending.length; start += 10) {
      const results = await Promise.allSettled(
        pending.slice(start, start + 10).map((delivery) => this.tryDeliver(delivery, now, reports)),
      );
      for (const result of results) {
        if (result.status === 'rejected') {
          this.logger.warn(`Daily briefing delivery failed: ${this.message(result.reason)}`);
        }
      }
    }
  }

  /**
   * "Send me today's briefing now" for the signed-in owner/admin, whatever
   * the hour. Returns the delivery state; a briefing that is still being
   * generated is delivered by the next scheduler run.
   */
  async requestNow(organizationId: string, userId: string, now = new Date()) {
    const user = (await this.users
      .findOne({ _id: userId, organizationId, status: UserStatus.ACTIVE })
      .lean()
      .exec()) as LeanUser | null;
    if (!user) return { status: 'SKIPPED', reason: 'User is not active' };
    const organization = await this.organizations
      .findById(organizationId, { timezone: 1 })
      .lean()
      .exec();
    const timezone = this.timezone(user.timezone, organization?.timezone);
    const delivery = await this.request(user, timezone, now);
    if (!delivery) return { status: 'SKIPPED' };
    if (delivery.status !== DailyBriefingDeliveryStatus.REQUESTED) {
      return {
        status: delivery.status,
        dateKey: delivery.dateKey,
        briefingId: delivery.briefingId ?? null,
        degraded: delivery.degraded ?? false,
      };
    }
    await this.tryDeliver(delivery, now);
    const latest = await this.deliveries.findById(delivery._id).lean().exec();
    return {
      status: latest?.status ?? delivery.status,
      dateKey: delivery.dateKey,
      briefingId: latest?.briefingId ?? null,
      degraded: latest?.degraded ?? false,
    };
  }

  private async request(user: LeanUser, timezone: string, now: Date) {
    const dateKey = localDateKey(now, timezone);
    const userId = String(user._id);
    let delivery: LeanDelivery | null = null;
    try {
      const created = await this.deliveries.create({
        organizationId: user.organizationId,
        userId,
        dateKey,
        timezone,
        status: DailyBriefingDeliveryStatus.REQUESTED,
        attempts: 0,
      });
      delivery = created.toObject() as LeanDelivery;
    } catch (error) {
      if ((error as { code?: number })?.code !== 11000) throw error;
      // Already requested today (another instance, or an earlier run).
      return (await this.deliveries.findOne({ userId, dateKey }).lean().exec()) as LeanDelivery | null;
    }
    await this.generate(delivery, user);
    return (await this.deliveries.findById(delivery._id).lean().exec()) as LeanDelivery | null;
  }

  private async generate(delivery: LeanDelivery, user: LeanUser) {
    try {
      const result = await this.executiveBriefings.generate(
        delivery.organizationId,
        delivery.userId,
        ExecutiveBriefingType.TODAY,
      );
      await this.deliveries.updateOne(
        { _id: delivery._id },
        { $set: { briefingId: result.briefingId }, $inc: { attempts: 1 } },
      );
    } catch (error) {
      await this.deliveries.updateOne(
        { _id: delivery._id },
        { $set: { lastError: this.message(error).slice(0, 2_000) }, $inc: { attempts: 1 } },
      );
      this.logger.warn(`Daily briefing generation failed for ${String(user._id)}: ${this.message(error)}`);
    }
  }

  private async tryDeliver(
    delivery: LeanDelivery,
    now: Date,
    reports?: Map<string, Promise<AttentionReport | null>>,
  ) {
    if (delivery.status !== DailyBriefingDeliveryStatus.REQUESTED) return;
    const user = (await this.users
      .findOne({ _id: delivery.userId, organizationId: delivery.organizationId, status: UserStatus.ACTIVE })
      .lean()
      .exec()) as LeanUser | null;
    if (!user) {
      await this.finish(delivery, DailyBriefingDeliveryStatus.FAILED, { lastError: 'User is no longer active' });
      return;
    }
    const briefing =
      delivery.briefingId && isValidObjectId(delivery.briefingId)
        ? await this.briefings.findOne({ _id: delivery.briefingId, organizationId: delivery.organizationId }).lean().exec()
        : null;
    const ready = briefing?.status === ExecutiveBriefingStatus.READY;
    const waitedTooLong = now.getTime() - (delivery.createdAt ?? now).getTime() > WAIT_FOR_BRIEFING_MS;
    if (!ready && !waitedTooLong) {
      const failed = !briefing || briefing.status === ExecutiveBriefingStatus.FAILED;
      const retryable = !briefing || briefing.failureRetryable === true;
      if (failed && retryable && delivery.attempts < MAX_GENERATION_ATTEMPTS) {
        await this.generate(delivery, user);
        return;
      }
      if (!failed) return; // still QUEUED / GENERATING: wait for the next run
    }

    const load = () =>
      this.attention
        .report(delivery.organizationId, { timezone: delivery.timezone }, { now })
        .catch((error: unknown) => {
          this.logger.warn(`Attention report unavailable for briefing email: ${this.message(error)}`);
          return null;
        });
    let pendingReport = reports?.get(delivery.organizationId);
    if (!pendingReport) {
      pendingReport = load();
      reports?.set(delivery.organizationId, pendingReport);
    }
    const attention = await pendingReport;
    const content = ready ? ((briefing!.content as Record<string, unknown>) ?? null) : null;
    const organization = await this.organizations.findById(delivery.organizationId, { name: 1 }).lean().exec();
    const dateLabel = this.dateLabel(now, delivery.timezone);
    const email = this.composeEmail(user.firstName, dateLabel, attention, content);
    await this.notifications.notifyDailyBriefing(
      {
        _id: user._id,
        organizationId: user.organizationId,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
      },
      {
        briefingId: delivery.briefingId ?? '',
        dateKey: delivery.dateKey,
        title: email.subject,
        message: email.preview,
        emailText: email.text,
        emailHtml: email.html,
        pdf: () =>
          this.pdf.render({
            organizationName: organization?.name,
            recipientName: `${user.firstName} ${user.lastName}`.trim(),
            dateLabel,
            timezone: delivery.timezone,
            content,
            attention,
          }),
      },
    );
    await this.finish(delivery, DailyBriefingDeliveryStatus.DELIVERED, {
      deliveredAt: now,
      degraded: !ready,
    });
  }

  composeEmail(
    firstName: string,
    dateLabel: string,
    attention: AttentionReport | null,
    content: Record<string, unknown> | null,
  ) {
    const pressing = (attention?.items ?? []).filter((item) => item.urgency !== 'CAN_WAIT');
    const subject = pressing.length
      ? `Good morning ${firstName}: ${pressing.length} ${pressing.length === 1 ? 'thing needs' : 'things need'} your attention today`
      : `Good morning ${firstName}: your briefing for ${dateLabel}`;
    const summary = typeof content?.summary === 'string' ? content.summary.trim() : '';
    const preview = (attention?.summary || summary || 'Your daily briefing is ready.').slice(0, 2_000);

    const textLines = [`Good morning ${firstName},`, ''];
    const html: string[] = [`<p>Good morning ${this.escape(firstName)},</p>`];
    if (attention) {
      textLines.push(attention.summary, '');
      html.push(`<h2 style="margin:16px 0 8px">Needs your attention</h2><p>${this.escape(attention.summary)}</p>`);
      for (const [urgency, label] of [
        ['URGENT', 'Urgent'],
        ['IMPORTANT', 'Important'],
        ['CAN_WAIT', 'Can wait'],
      ] as const) {
        const items = attention.items.filter((item) => item.urgency === urgency).slice(0, 8);
        if (!items.length) continue;
        textLines.push(`${label}:`);
        html.push(`<h3 style="margin:12px 0 4px">${label}</h3><ul>`);
        for (const item of items) {
          textLines.push(`- ${item.headline} - ${item.why} Next: ${item.recommendedAction}`);
          html.push(
            `<li><strong>${this.escape(item.headline)}</strong><br>${this.escape(item.why)}<br><em>Next: ${this.escape(item.recommendedAction)}</em></li>`,
          );
        }
        textLines.push('');
        html.push('</ul>');
      }
    }
    if (summary) {
      textLines.push('Briefing summary:', summary, '');
      html.push(`<h2 style="margin:16px 0 8px">Briefing</h2><p>${this.escape(summary)}</p>`);
    } else {
      textLines.push('The full AI briefing could not be prepared this morning; the list above comes straight from your Noltra data.', '');
      html.push('<p><em>The full AI briefing could not be prepared this morning; the list above comes straight from your Noltra data.</em></p>');
    }
    const metrics = Array.isArray(content?.headlineMetrics) ? (content!.headlineMetrics as Record<string, unknown>[]) : [];
    if (metrics.length) {
      html.push('<ul>');
      for (const metric of metrics.slice(0, 6)) {
        if (typeof metric.label !== 'string') continue;
        const value = typeof metric.value === 'number' || typeof metric.value === 'string' ? String(metric.value) : '';
        textLines.push(`- ${metric.label}: ${value}`);
        html.push(`<li>${this.escape(metric.label)}: <strong>${this.escape(value)}</strong></li>`);
      }
      html.push('</ul>');
    }
    textLines.push('', 'The full briefing is attached as a PDF and in Noltra.');
    html.push('<p>The full briefing is attached as a PDF and is in Noltra under Chief of Staff.</p>');
    return { subject, preview, text: textLines.join('\n'), html: html.join('') };
  }

  private async finish(
    delivery: LeanDelivery,
    status: DailyBriefingDeliveryStatus,
    extra: Partial<DailyBriefingDelivery>,
  ) {
    await this.deliveries.updateOne(
      { _id: delivery._id, status: DailyBriefingDeliveryStatus.REQUESTED },
      { $set: { status, ...extra } },
    );
  }

  private async activeOrganizations(ids: string[]) {
    const valid = [...new Set(ids)].filter((id) => isValidObjectId(id));
    const organizations = await this.organizations
      .find({ _id: { $in: valid }, status: OrganizationStatus.ACTIVE })
      .select({ timezone: 1 })
      .lean()
      .exec();
    return new Map(organizations.map((organization) => [String(organization._id), organization]));
  }

  private timezone(...candidates: (string | undefined)[]) {
    for (const candidate of candidates) {
      if (!candidate) continue;
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: candidate });
        return candidate;
      } catch {
        // invalid zone: try the next one
      }
    }
    return 'UTC';
  }

  localHour(now: Date, timezone: string) {
    const hour = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', hourCycle: 'h23' })
      .formatToParts(now)
      .find((part) => part.type === 'hour')?.value;
    return Number(hour);
  }

  private dateLabel(now: Date, timezone: string) {
    return new Intl.DateTimeFormat('en-US', { timeZone: timezone, dateStyle: 'full' }).format(now);
  }

  private escape(value: string) {
    return value
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#039;');
  }

  private message(error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
}
