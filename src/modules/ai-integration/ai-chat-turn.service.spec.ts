import { ConfigService } from '@nestjs/config';
import { AgentType } from '../../common/enums/agent-type.enum';
import { AiActionType } from '../../database/schemas/ai-action-proposal.schema';
import { AiActionsService } from '../ai-actions/ai-actions.service';
import { BusinessMemoryService } from '../business-memory/business-memory.service';
import { AiChatContextService } from './ai-chat-context.service';
import { AiChatReplyService } from './ai-chat-reply.service';
import { AiChatResponseValidator } from './ai-chat-response.validator';
import { AiChatTurnService } from './ai-chat-turn.service';
import { AiServiceClient } from './ai-service.client';

describe('AiChatTurnService', () => {
  const organizationId = 'organization-1';
  const messageId = 'message-1';
  const agent = {
    id: '66cc9bdfa847ea856c7b41a1',
    name: 'Laura',
    type: AgentType.CHIEF_OF_STAFF,
  };
  const request = {
    schemaVersion: '1.0' as const,
    turnId: 'chat-turn-message-1',
    idempotencyKey: 'chat-turn-message-1',
    organizationId,
    requester: { userId: 'user-1', name: 'Test Organizer' },
    conversation: {
      id: 'conversation-1',
      title: 'New Chat',
      selectedAgent: agent,
    },
    message: {
      id: messageId,
      senderType: 'USER' as const,
      content: 'Create a high priority follow-up task',
      createdAt: '2026-10-20T03:00:00.000Z',
    },
    recentMessages: [],
    historyPage: {
      included: 0,
      hasOlder: false,
      olderMessagesCursor: null,
    },
    pendingDrafts: [],
    context: {
      effectiveTimezone: 'Asia/Dhaka',
      language: 'en',
      currentTime: '2026-10-20T03:00:00.000Z',
    },
  };
  const context = { build: jest.fn() };
  const aiService = { request: jest.fn() };
  const validator = { validate: jest.fn(), memories: jest.fn() };
  const memory = { ingestFromChat: jest.fn() };
  const replies = { persist: jest.fn() };
  const actions = { ingestChatDraft: jest.fn() };
  let service: AiChatTurnService;

  beforeEach(() => {
    jest.resetAllMocks();
    context.build.mockResolvedValue({ request });
    aiService.request.mockResolvedValue({ raw: true });
    validator.validate.mockReturnValue({
      schemaVersion: '1.0',
      turnId: request.turnId,
      conversationId: request.conversation.id,
      inReplyToMessageId: messageId,
      reply: { id: 'reply-1', content: 'Ready for review.', agent },
      result: {
        type: 'TASK_PROPOSAL',
        draftId: 'task-1',
        proposal: { title: 'Follow up', priority: 'HIGH' },
      },
    });
    actions.ingestChatDraft.mockResolvedValue({ id: 'proposal-1' });
    validator.memories.mockReturnValue([]);
    memory.ingestFromChat.mockResolvedValue(0);
    replies.persist.mockResolvedValue({
      created: true,
      message: { _id: 'ai-message-1' },
    });
    service = new AiChatTurnService(
      context as unknown as AiChatContextService,
      aiService as unknown as AiServiceClient,
      validator as unknown as AiChatResponseValidator,
      replies as unknown as AiChatReplyService,
      actions as unknown as AiActionsService,
      { get: jest.fn().mockReturnValue(45_000) } as unknown as ConfigService,
      memory as unknown as BusinessMemoryService,
    );
  });

  it('persists a validated task draft and its AI reply', async () => {
    await expect(service.process(organizationId, messageId)).resolves.toEqual(
      expect.objectContaining({
        proposal: { id: 'proposal-1' },
        assistantMessageId: 'ai-message-1',
      }),
    );
    expect(aiService.request).toHaveBeenCalledWith('/api/v1/ai/chat', request, {
      timeoutMs: 45_000,
    });
    expect(actions.ingestChatDraft).toHaveBeenCalledWith(
      organizationId,
      expect.objectContaining({
        draftId: 'task-1',
        actionType: AiActionType.CREATE_TASK,
      }),
    );
    expect(replies.persist).toHaveBeenCalledWith(
      expect.objectContaining({ sourceMessageId: messageId }),
    );
  });

  it('sends every queued user message to the dedicated AI chat route', async () => {
    await service.process(organizationId, messageId);

    expect(aiService.request).toHaveBeenCalledTimes(1);
  });

  it('maps a CRM chat result into the shared approval lifecycle', async () => {
    validator.validate.mockReturnValue({
      schemaVersion: '1.0',
      turnId: request.turnId,
      conversationId: request.conversation.id,
      inReplyToMessageId: messageId,
      reply: { id: 'reply-crm-1', content: 'Ready for review.', agent },
      result: {
        type: 'CRM_RECORD_UPDATE_PROPOSAL',
        draftId: 'crm-product-1',
        proposal: {
          provider: 'HUBSPOT',
          objectType: 'products',
          externalId: '123',
          properties: { price: 125 },
        },
      },
    });

    await service.process(organizationId, messageId);

    expect(actions.ingestChatDraft).toHaveBeenCalledWith(
      organizationId,
      expect.objectContaining({
        draftId: 'crm-product-1',
        actionType: AiActionType.UPDATE_CRM_RECORD,
      }),
    );
  });

  it('ingests every draft of a turn that prepared several pieces of work', async () => {
    const task = {
      type: 'TASK_PROPOSAL' as const,
      draftId: 'chat-draft-task-message-1',
      proposal: { title: 'Follow up with John' },
    };
    const meeting = {
      type: 'CLARIFICATION' as const,
      draft: {
        id: 'chat-draft-meeting-message-1-2',
        kind: 'MEETING' as const,
        payload: { title: 'Meeting with John' },
      },
      questions: [
        {
          id: 'meeting-start-time',
          field: 'startsAt',
          question: 'When?',
          inputType: 'datetime' as const,
          required: true,
        },
      ],
    };
    const crm = {
      type: 'CRM_RECORD_UPDATE_PROPOSAL' as const,
      draftId: 'chat-draft-crm-message-1-3',
      proposal: { provider: 'HUBSPOT', objectType: 'contacts', externalId: '7', properties: { phone: '1' } },
    };
    validator.validate.mockReturnValue({
      schemaVersion: '1.0',
      turnId: request.turnId,
      conversationId: request.conversation.id,
      inReplyToMessageId: messageId,
      reply: { id: 'reply-multi', content: 'Three drafts are ready.', agent },
      result: task,
      results: [task, meeting, crm],
    });
    actions.ingestChatDraft
      .mockResolvedValueOnce({ id: 'proposal-task' })
      .mockResolvedValueOnce({ id: 'proposal-meeting' })
      .mockResolvedValueOnce({ id: 'proposal-crm' });

    const outcome = await service.process(organizationId, messageId);

    expect(actions.ingestChatDraft).toHaveBeenCalledTimes(3);
    expect(actions.ingestChatDraft).toHaveBeenNthCalledWith(
      2,
      organizationId,
      expect.objectContaining({
        draftId: 'chat-draft-meeting-message-1-2',
        actionType: AiActionType.SCHEDULE_MEETING,
        clarificationQuestions: meeting.questions,
      }),
    );
    expect(actions.ingestChatDraft).toHaveBeenNthCalledWith(
      3,
      organizationId,
      expect.objectContaining({
        draftId: 'chat-draft-crm-message-1-3',
        actionType: AiActionType.UPDATE_CRM_RECORD,
      }),
    );
    expect(outcome.proposal).toEqual({ id: 'proposal-task' });
    expect(outcome.proposals).toEqual([
      { id: 'proposal-task' },
      { id: 'proposal-meeting' },
      { id: 'proposal-crm' },
    ]);
    expect(replies.persist).toHaveBeenCalledTimes(1);
  });

  it('stores the memories the agent proposed for the owner to review', async () => {
    const proposed = [
      {
        kind: 'COMMITMENT',
        content: 'Send Kongkon the proposal by 2026-11-20.',
      },
    ];
    validator.memories.mockReturnValue(proposed);

    await service.process(organizationId, messageId);

    expect(validator.memories).toHaveBeenCalledWith({ raw: true });
    expect(memory.ingestFromChat).toHaveBeenCalledWith(
      organizationId,
      proposed,
      {
        messageId,
        conversationId: request.conversation.id,
        agent,
      },
    );
  });
});
