import { Global, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';
import {
  Organization,
  OrganizationSchema,
} from '../schemas/organization.schema';
import { User, UserSchema } from '../schemas/user.schema';
import { Integration, IntegrationSchema } from '../schemas/integration.schema';
import { CallLog, CallLogSchema } from '../schemas/call-log.schema';
import { Approval, ApprovalSchema } from '../schemas/approval.schema';
import { TaskItem, TaskItemSchema } from '../schemas/task-item.schema';
import { UsageRecord, UsageRecordSchema } from '../schemas/usage-record.schema';
import {
  UsageBillingPeriod,
  UsageBillingPeriodSchema,
} from '../schemas/usage-billing-period.schema';
import {
  CallUsagePeriod,
  CallUsagePeriodSchema,
} from '../schemas/call-usage-period.schema';
import { AuditLog, AuditLogSchema } from '../schemas/audit-log.schema';
import { AuthSession, AuthSessionSchema } from '../schemas/auth-session.schema';
import { AuthToken, AuthTokenSchema } from '../schemas/auth-token.schema';
import {
  PackageInquiry,
  PackageInquirySchema,
} from '../schemas/package-inquiry.schema';
import {
  CallRecording,
  CallRecordingSchema,
} from '../schemas/call-recording.schema';
import {
  TwilioSetting,
  TwilioSettingSchema,
} from '../schemas/twilio-setting.schema';
import {
  TwilioAccount,
  TwilioAccountSchema,
} from '../schemas/twilio-account.schema';
import {
  TwilioPhoneNumber,
  TwilioPhoneNumberSchema,
} from '../schemas/twilio-phone-number.schema';
import {
  OnboardingSetup,
  OnboardingSetupSchema,
} from '../schemas/onboarding-setup.schema';
import {
  OnboardingAvailability,
  OnboardingAvailabilitySchema,
} from '../schemas/onboarding-availability.schema';
import {
  SubscriptionPlan,
  SubscriptionPlanSchema,
} from '../schemas/subscription-plan.schema';
import {
  SetupPackage,
  SetupPackageSchema,
} from '../schemas/setup-package.schema';
import {
  OrganizationSubscription,
  OrganizationSubscriptionSchema,
} from '../schemas/organization-subscription.schema';
import {
  RevenueSnapshot,
  RevenueSnapshotSchema,
} from '../schemas/revenue-snapshot.schema';
import { Invoice, InvoiceSchema } from '../schemas/invoice.schema';
import {
  CancellationRequest,
  CancellationRequestSchema,
} from '../schemas/cancellation-request.schema';
import { MeetingBot, MeetingBotSchema } from '../schemas/meeting-bot.schema';
import {
  MeetingTranscript,
  MeetingTranscriptSchema,
} from '../schemas/meeting-transcript.schema';
import {
  RecallZoomConnection,
  RecallZoomConnectionSchema,
} from '../schemas/recall-zoom-connection.schema';
import {
  RecallWebhookEvent,
  RecallWebhookEventSchema,
} from '../schemas/recall-webhook-event.schema';
import { TeamMember, TeamMemberSchema } from '../schemas/team-member.schema';
import { ZoomMeeting, ZoomMeetingSchema } from '../schemas/zoom-meeting.schema';
import {
  ZoomMeetingTranscript,
  ZoomMeetingTranscriptSchema,
} from '../schemas/zoom-meeting-transcript.schema';
import {
  MeetingOAuthState,
  MeetingOAuthStateSchema,
} from '../schemas/meeting-oauth-state.schema';
import {
  PlatformMeeting,
  PlatformMeetingSchema,
} from '../schemas/platform-meeting.schema';
import {
  ManagedCalendarEvent,
  ManagedCalendarEventSchema,
} from '../schemas/managed-calendar-event.schema';
import {
  Conversation,
  ConversationSchema,
} from '../schemas/conversation.schema';
import { Message, MessageSchema } from '../schemas/message.schema';
import {
  MessageAttachment,
  MessageAttachmentSchema,
} from '../schemas/message-attachment.schema';
import {
  NotificationPreference,
  NotificationPreferenceSchema,
} from '../schemas/notification-preference.schema';
import { AiSetting, AiSettingSchema } from '../schemas/ai-setting.schema';
import {
  AiActionProposal,
  AiActionProposalSchema,
} from '../schemas/ai-action-proposal.schema';
import { Agent, AgentSchema } from '../schemas/agent.schema';
import {
  AiSourceAnalysis,
  AiSourceAnalysisSchema,
} from '../schemas/ai-source-analysis.schema';
import {
  AddonProduct,
  AddonProductSchema,
} from '../schemas/addon-product.schema';
import {
  CustomerContact,
  CustomerContactSchema,
} from '../schemas/customer-contact.schema';
import {
  OrganizationAgentSetting,
  OrganizationAgentSettingSchema,
} from '../schemas/organization-agent-setting.schema';
import {
  PlatformServiceControl,
  PlatformServiceControlSchema,
} from '../schemas/platform-service-control.schema';
import {
  MeetingFollowUp,
  MeetingFollowUpSchema,
} from '../schemas/meeting-follow-up.schema';
import {
  CustomerHealthSnapshot,
  CustomerHealthSnapshotSchema,
} from '../schemas/customer-health-snapshot.schema';
import { EmailDraft, EmailDraftSchema } from '../schemas/email-draft.schema';

@Global()
@Module({
  imports: [
    MongooseModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        uri: config.get<string>('database.mongoUri'),
      }),
    }),
    MongooseModule.forFeature([
      { name: Organization.name, schema: OrganizationSchema },
      { name: User.name, schema: UserSchema },
      { name: Integration.name, schema: IntegrationSchema },
      { name: CallLog.name, schema: CallLogSchema },
      { name: Approval.name, schema: ApprovalSchema },
      { name: TaskItem.name, schema: TaskItemSchema },
      { name: UsageRecord.name, schema: UsageRecordSchema },
      { name: UsageBillingPeriod.name, schema: UsageBillingPeriodSchema },
      { name: CallUsagePeriod.name, schema: CallUsagePeriodSchema },
      { name: AuditLog.name, schema: AuditLogSchema },
      { name: AuthSession.name, schema: AuthSessionSchema },
      { name: AuthToken.name, schema: AuthTokenSchema },
      { name: PackageInquiry.name, schema: PackageInquirySchema },
      { name: CallRecording.name, schema: CallRecordingSchema },
      { name: TwilioSetting.name, schema: TwilioSettingSchema },
      { name: TwilioAccount.name, schema: TwilioAccountSchema },
      { name: TwilioPhoneNumber.name, schema: TwilioPhoneNumberSchema },
      { name: OnboardingSetup.name, schema: OnboardingSetupSchema },
      {
        name: OnboardingAvailability.name,
        schema: OnboardingAvailabilitySchema,
      },
      { name: SubscriptionPlan.name, schema: SubscriptionPlanSchema },
      { name: SetupPackage.name, schema: SetupPackageSchema },
      { name: RevenueSnapshot.name, schema: RevenueSnapshotSchema },
      { name: Invoice.name, schema: InvoiceSchema },
      { name: CancellationRequest.name, schema: CancellationRequestSchema },
      { name: MeetingBot.name, schema: MeetingBotSchema },
      { name: MeetingTranscript.name, schema: MeetingTranscriptSchema },
      {
        name: RecallZoomConnection.name,
        schema: RecallZoomConnectionSchema,
      },
      { name: RecallWebhookEvent.name, schema: RecallWebhookEventSchema },
      {
        name: OrganizationSubscription.name,
        schema: OrganizationSubscriptionSchema,
      },
      { name: TeamMember.name, schema: TeamMemberSchema },
      { name: ZoomMeeting.name, schema: ZoomMeetingSchema },
      { name: ZoomMeetingTranscript.name, schema: ZoomMeetingTranscriptSchema },
      { name: MeetingOAuthState.name, schema: MeetingOAuthStateSchema },
      { name: PlatformMeeting.name, schema: PlatformMeetingSchema },
      {
        name: ManagedCalendarEvent.name,
        schema: ManagedCalendarEventSchema,
      },
      { name: Conversation.name, schema: ConversationSchema },
      { name: Message.name, schema: MessageSchema },
      {
        name: MessageAttachment.name,
        schema: MessageAttachmentSchema,
      },
      {
        name: NotificationPreference.name,
        schema: NotificationPreferenceSchema,
      },
      { name: AiSetting.name, schema: AiSettingSchema },
      {
        name: AiActionProposal.name,
        schema: AiActionProposalSchema,
      },
      { name: Agent.name, schema: AgentSchema },
      { name: AiSourceAnalysis.name, schema: AiSourceAnalysisSchema },
      { name: AddonProduct.name, schema: AddonProductSchema },
      { name: CustomerContact.name, schema: CustomerContactSchema },
      {
        name: OrganizationAgentSetting.name,
        schema: OrganizationAgentSettingSchema,
      },
      {
        name: PlatformServiceControl.name,
        schema: PlatformServiceControlSchema,
      },
      { name: MeetingFollowUp.name, schema: MeetingFollowUpSchema },
      {
        name: CustomerHealthSnapshot.name,
        schema: CustomerHealthSnapshotSchema,
      },
      { name: EmailDraft.name, schema: EmailDraftSchema },
    ]),
  ],
  exports: [MongooseModule],
})
export class DatabaseModule {}
