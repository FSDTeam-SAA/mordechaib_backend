import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import {
  AiSourceAnalysis,
  AiSourceAnalysisSchema,
} from '../../database/schemas/ai-source-analysis.schema';
import { CrmDeal, CrmDealSchema } from '../../database/schemas/crm-deal.schema';
import {
  DailyBriefingDelivery,
  DailyBriefingDeliverySchema,
} from '../../database/schemas/daily-briefing-delivery.schema';
import {
  ExecutiveBriefing,
  ExecutiveBriefingSchema,
} from '../../database/schemas/executive-briefing.schema';
import {
  PlatformMeeting,
  PlatformMeetingSchema,
} from '../../database/schemas/platform-meeting.schema';
import {
  SupportTicket,
  SupportTicketSchema,
} from '../../database/schemas/support-ticket.schema';
import { AiIntegrationModule } from '../ai-integration/ai-integration.module';
import { ChiefOfStaffModule } from '../chief-of-staff/chief-of-staff.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { SettingsModule } from '../settings/settings.module';
import { AttentionSignalsService } from './attention-signals.service';
import { AttentionService } from './attention.service';
import { BriefingPdfService } from './briefing-pdf.service';
import { DailyBriefingService } from './daily-briefing.service';
import { ProactiveController } from './proactive.controller';
import { ProactiveScheduler } from './proactive.scheduler';

/**
 * Laura's proactive layer: the attention monitor (hourly alerts), the daily
 * morning briefing (email + PDF + notification) and the on-demand
 * "what needs my attention" report.
 */
@Module({
  imports: [
    AiIntegrationModule,
    ChiefOfStaffModule,
    NotificationsModule,
    SettingsModule,
    MongooseModule.forFeature([
      { name: DailyBriefingDelivery.name, schema: DailyBriefingDeliverySchema },
      { name: ExecutiveBriefing.name, schema: ExecutiveBriefingSchema },
      { name: CrmDeal.name, schema: CrmDealSchema },
      { name: SupportTicket.name, schema: SupportTicketSchema },
      { name: PlatformMeeting.name, schema: PlatformMeetingSchema },
      { name: AiSourceAnalysis.name, schema: AiSourceAnalysisSchema },
    ]),
  ],
  controllers: [ProactiveController],
  providers: [
    AttentionSignalsService,
    AttentionService,
    BriefingPdfService,
    DailyBriefingService,
    ProactiveScheduler,
  ],
  exports: [AttentionService],
})
export class ProactiveModule {}
