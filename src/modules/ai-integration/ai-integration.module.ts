import { BullModule } from '@nestjs/bullmq';
import { forwardRef, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';
import {
  Organization,
  OrganizationSchema,
} from '../../database/schemas/organization.schema';
import {
  CallRecording,
  CallRecordingSchema,
} from '../../database/schemas/call-recording.schema';
import { AiJobsProcessor } from './ai-jobs.processor';
import { AI_JOBS_QUEUE, AiJobsQueue } from './ai-jobs.queue';
import { AiServiceClient } from './ai-service.client';
import { AiActionsModule } from '../ai-actions/ai-actions.module';
import { AiSourceContextModule } from '../ai-internal/ai-internal.module';
import { AiActionClarificationWorkflowService } from './ai-action-clarification-workflow.service';
import { Agent, AgentSchema } from '../../database/schemas/agent.schema';
import {
  Conversation,
  ConversationSchema,
} from '../../database/schemas/conversation.schema';
import { Message, MessageSchema } from '../../database/schemas/message.schema';
import { AiAnalysisResponseValidator } from './ai-analysis-response.validator';
import { AiChatReplyService } from './ai-chat-reply.service';
import { AiTelemetryModule } from '../ai-telemetry/ai-telemetry.module';
import { EmailModule } from '../email/email.module';
import { OrganizationAgentSettingsModule } from '../organization-agent-settings/organization-agent-settings.module';
import { AiChatAgentResolver } from './ai-chat-agent-resolver.service';
import { AiChatContextService } from './ai-chat-context.service';
import { AiChatResponseValidator } from './ai-chat-response.validator';
import { AiChatTurnService } from './ai-chat-turn.service';
import { SystemServicesModule } from '../system-services/system-services.module';
import { AiStreamingClient } from './ai-streaming.client';
import { AiChatStreamingService } from './ai-chat-streaming.service';
import { BusinessMemoryModule } from '../business-memory/business-memory.module';
import { UsageModule } from '../usage/usage.module';

function redisConnection(urlValue: string) {
  const url = new URL(urlValue);
  const database = url.pathname ? Number(url.pathname.slice(1) || 0) : 0;
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    username: url.username ? decodeURIComponent(url.username) : undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
    db: Number.isFinite(database) ? database : 0,
    ...(url.protocol === 'rediss:' ? { tls: {} } : {}),
    maxRetriesPerRequest: null,
  };
}

@Module({
  imports: [
    ConfigModule,
    forwardRef(() => AiActionsModule),
    AiSourceContextModule,
    AiTelemetryModule,
    BusinessMemoryModule,
    EmailModule,
    OrganizationAgentSettingsModule,
    SystemServicesModule,
    UsageModule,
    MongooseModule.forFeature([
      { name: Organization.name, schema: OrganizationSchema },
      { name: CallRecording.name, schema: CallRecordingSchema },
      { name: Agent.name, schema: AgentSchema },
      { name: Conversation.name, schema: ConversationSchema },
      { name: Message.name, schema: MessageSchema },
    ]),
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        connection: redisConnection(
          config.get<string>('redis.url', 'redis://127.0.0.1:6379'),
        ),
      }),
    }),
    BullModule.registerQueue({ name: AI_JOBS_QUEUE }),
  ],
  providers: [
    AiServiceClient,
    AiStreamingClient,
    AiChatStreamingService,
    AiJobsQueue,
    AiJobsProcessor,
    AiActionClarificationWorkflowService,
    AiAnalysisResponseValidator,
    AiChatReplyService,
    AiChatAgentResolver,
    AiChatContextService,
    AiChatResponseValidator,
    AiChatTurnService,
  ],
  exports: [
    AiServiceClient,
    AiJobsQueue,
    AiActionClarificationWorkflowService,
    AiSourceContextModule,
    AiChatAgentResolver,
    AiChatStreamingService,
  ],
})
export class AiIntegrationModule {}
