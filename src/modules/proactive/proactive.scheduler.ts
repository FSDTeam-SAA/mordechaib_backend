import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { Model } from 'mongoose';
import { OrganizationStatus } from '../../common/enums/organization-status.enum';
import { UserRole } from '../../common/enums/user-role.enum';
import { UserStatus } from '../../common/enums/user-status.enum';
import { Organization } from '../../database/schemas/organization.schema';
import { User } from '../../database/schemas/user.schema';
import { NotificationsService } from '../notifications/notifications.service';
import { AttentionService } from './attention.service';
import { DailyBriefingService } from './daily-briefing.service';

/**
 * Schedules (6-field cron, seconds first). Overridable for staging and timer
 * tests (e.g. every 30 seconds: PROACTIVE_BRIEFING_CRON with seconds field
 * "star-slash-30" and the other five fields "*"). Read when the module
 * loads, so set them before the app starts.
 */
const BRIEFING_CRON = process.env.PROACTIVE_BRIEFING_CRON?.trim() || '0 */10 * * * *';
const MONITOR_CRON = process.env.PROACTIVE_MONITOR_CRON?.trim() || '0 5 * * * *';

/** Most NEW alerts one organization can receive from a single monitor run. */
const MAX_ALERTS_PER_RUN = 10;
/** Signals considered per run (already-announced ones are skipped cheaply). */
const MAX_SIGNALS_CONSIDERED = 60;
const ORG_BATCH = 100;

@Injectable()
export class ProactiveScheduler {
  private readonly logger = new Logger(ProactiveScheduler.name);
  private briefingRunning = false;
  private monitorRunning = false;

  constructor(
    private readonly dailyBriefings: DailyBriefingService,
    private readonly attention: AttentionService,
    private readonly notifications: NotificationsService,
    private readonly config: ConfigService,
    @InjectModel(Organization.name)
    private readonly organizations: Model<Organization>,
    @InjectModel(User.name) private readonly users: Model<User>,
  ) {}

  private get enabled() {
    return this.config.get<boolean>('proactive.enabled', true);
  }

  /** Request due morning briefings, then send the ones that are ready. */
  @Cron(BRIEFING_CRON)
  async runDailyBriefings(now = new Date()) {
    if (!this.enabled || this.briefingRunning) return;
    this.briefingRunning = true;
    try {
      await this.dailyBriefings.requestDue(now);
      await this.dailyBriefings.deliverPending(now);
    } catch (error) {
      this.logger.error(`Daily briefing run failed: ${this.message(error)}`);
    } finally {
      this.briefingRunning = false;
    }
  }

  /**
   * Hourly watch over every active organization: anything newly urgent or
   * important becomes an in-app alert for owners/admins (urgent ones are
   * emailed too). Each item is announced once per escalation stage.
   */
  @Cron(MONITOR_CRON)
  async runAttentionMonitor(now = new Date()) {
    if (!this.enabled || this.monitorRunning) return;
    this.monitorRunning = true;
    try {
      let afterId: unknown;
      for (;;) {
        const organizations = await this.organizations
          .find({
            status: OrganizationStatus.ACTIVE,
            ...(afterId ? { _id: { $gt: afterId } } : {}),
          })
          .select({ _id: 1 })
          .sort({ _id: 1 })
          .limit(ORG_BATCH)
          .lean()
          .exec();
        if (!organizations.length) break;
        afterId = organizations.at(-1)!._id;
        for (const organization of organizations) {
          await this.monitorOrganization(String(organization._id), now).catch((error: unknown) =>
            this.logger.warn(`Attention monitor failed for ${String(organization._id)}: ${this.message(error)}`),
          );
        }
        if (organizations.length < ORG_BATCH) break;
      }
    } finally {
      this.monitorRunning = false;
    }
  }

  async monitorOrganization(organizationId: string, now = new Date()) {
    const signals = (await this.attention.collect(organizationId, now))
      .filter((signal) => signal.urgency !== 'CAN_WAIT')
      .slice(0, MAX_SIGNALS_CONSIDERED);
    if (!signals.length) return 0;
    const recipients = await this.users
      .find({
        organizationId,
        status: UserStatus.ACTIVE,
        role: { $in: [UserRole.OWNER, UserRole.ADMIN] },
      })
      .select({ organizationId: 1, email: 1, firstName: 1, lastName: 1 })
      .lean()
      .exec();
    let sent = 0;
    for (const signal of signals) {
      if (sent >= MAX_ALERTS_PER_RUN) break;
      const item = this.attention.fallbackItem(signal);
      const results = await Promise.allSettled(
        recipients.map((user) =>
          this.notifications.notifyAttention(
            {
              _id: user._id,
              organizationId: user.organizationId,
              email: user.email,
              firstName: user.firstName,
              lastName: user.lastName,
            },
            {
              kind: item.kind,
              urgency: item.urgency,
              headline: item.headline,
              why: item.why,
              recommendedAction: item.recommendedAction,
              actionUrl: item.actionUrl,
              entityId: item.entityId,
              stage: item.stage,
            },
          ),
        ),
      );
      // Only a newly created alert counts: items already announced at this
      // stage don't use up the cap, so item 11+ is not starved.
      sent += results.some((result) => result.status === 'fulfilled' && result.value) ? 1 : 0;
    }
    return sent;
  }

  private message(error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
}
