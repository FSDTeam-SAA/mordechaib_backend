import { AiProposalSourceType } from '../../database/schemas/ai-action-proposal.schema';
import { AiActionsService } from '../ai-actions/ai-actions.service';
import { SourceAnalysesRepository } from '../source-analyses/source-analyses.repository';
import { CallIntelligenceService } from './call-intelligence.service';
import { CallIntelligenceItemKind } from './dto/list-call-intelligence-query.dto';
import { MeetingBotStatus } from '../../common/enums/meeting-bot-status.enum';
import {
  aiActionSourceKey,
  createEmptyAiActionSourceSummary,
} from '../../common/helpers/ai-action-source.helper';

const queryResult = (value: unknown) => ({
  select: jest.fn().mockReturnThis(),
  lean: jest.fn().mockReturnThis(),
  exec: jest.fn().mockResolvedValue(value),
});

const listQueryResult = (value: unknown) => ({
  sort: jest.fn().mockReturnThis(),
  limit: jest.fn().mockReturnThis(),
  lean: jest.fn().mockReturnThis(),
  exec: jest.fn().mockResolvedValue(value),
});

const countQueryResult = (value: number) => ({
  exec: jest.fn().mockResolvedValue(value),
});

const unavailableCrmContext = {
  availability: 'UNAVAILABLE',
  reason: 'No customer is linked.',
  customer: null,
  resolution: null,
  linkedDealCount: 0,
  revenue: { availability: 'UNAVAILABLE' },
  commercial: null,
};

const commercialContextMock = () => ({
  resolve: jest.fn().mockResolvedValue(unavailableCrmContext),
});

describe('CallIntelligenceService', () => {
  it('lists call and meeting sources together with details links', async () => {
    const callRecording = {
      _id: '66cc9bdfa847ea856c7b4101',
      callSid: 'CA123',
      recordingSid: 'RE123',
      recordingStatus: 'completed',
      recordingDuration: 75,
      aiStatus: 'COMPLETED',
      localFilePath: 'recordings/RE123.wav',
      createdAt: new Date('2026-09-17T10:00:00.000Z'),
    };
    const meeting = {
      _id: '66cc9bdfa847ea856c7b4102',
      platform: 'GOOGLE_MEET',
      botName: 'Noltra AI Notetaker',
      status: 'COMPLETED',
      recordingId: 'recording-1',
      transcriptId: 'transcript-1',
      createdAt: new Date('2026-09-17T09:00:00.000Z'),
      metadata: { platformMeetingId: '66cc9bdfa847ea856c7b4103' },
    };
    const callRecordings = {
      find: jest.fn().mockReturnValue(listQueryResult([callRecording])),
      countDocuments: jest.fn().mockReturnValue(countQueryResult(1)),
      aggregate: jest.fn().mockReturnValue({
        exec: jest
          .fn()
          .mockResolvedValue([
            { aiProcessedCalls: 1, averageCallDurationSeconds: 75 },
          ]),
      }),
    };
    const meetingBots = {
      find: jest.fn().mockReturnValue(listQueryResult([meeting])),
      countDocuments: jest.fn().mockReturnValue(countQueryResult(1)),
    };
    const legacyZoomMeetings = {
      aggregate: jest
        .fn()
        .mockReturnValueOnce({ exec: jest.fn().mockResolvedValue([]) })
        .mockReturnValueOnce({ exec: jest.fn().mockResolvedValue([]) }),
    };
    const callLogs = {
      find: jest.fn().mockReturnValue(
        queryResult([
          {
            callSid: 'CA123',
            direction: 'OUTBOUND',
            status: 'COMPLETED',
            fromNumber: '+10000000000',
            toNumber: '+12222222222',
            contactId: '66cc9bdfa847ea856c7b4104',
            startedAt: new Date('2026-09-17T09:59:00.000Z'),
            durationSeconds: 75,
          },
        ]),
      ),
    };
    const platformMeetings = {
      find: jest.fn().mockReturnValue(
        queryResult([
          {
            _id: '66cc9bdfa847ea856c7b4103',
            title: 'Project review',
            durationMinutes: 30,
          },
        ]),
      ),
    };
    const callActionSummary = {
      ...createEmptyAiActionSourceSummary(),
      total: 1,
      meetings: 1,
      needsClarification: 1,
      hasUserActionRequired: true,
    };
    const service = new CallIntelligenceService(
      meetingBots as never,
      {} as never,
      legacyZoomMeetings as never,
      {} as never,
      callRecordings as never,
      callLogs as never,
      platformMeetings as never,
      {} as never,
      {
        summarizeSources: jest.fn().mockResolvedValue(
          new Map([
            [
              aiActionSourceKey({
                type: AiProposalSourceType.CALL_TRANSCRIPT,
                id: callRecording._id,
              }),
              callActionSummary,
            ],
          ]),
        ),
      } as never,
      {} as never,
      {
        listActiveSummaries: jest.fn().mockResolvedValue([
          {
            id: '66cc9bdfa847ea856c7b4104',
            name: 'Marvin McKinney',
            phone: '+12222222222',
          },
        ]),
      } as never,
      {} as never,
      commercialContextMock() as never,
    );

    const result = await service.list('66cc9bdfa847ea856c7b4199', {
      page: 1,
      limit: 20,
    });

    expect(result).toEqual(
      expect.objectContaining({
        summary: expect.objectContaining({
          totalSources: 2,
          totalCalls: 1,
          totalMeetings: 1,
          aiProcessedCalls: 1,
          averageCallDurationSeconds: 75,
          aiAutoAnsweredCalls: expect.objectContaining({ available: false }),
        }),
        total: 2,
        page: 1,
        limit: 20,
        pages: 1,
      }),
    );
    expect(result.items).toEqual([
      expect.objectContaining({
        kind: CallIntelligenceItemKind.CALL,
        sourceId: callRecording._id,
        source: {
          type: AiProposalSourceType.CALL_TRANSCRIPT,
          id: callRecording._id,
        },
        transcriptAvailable: true,
        audioAvailable: true,
        callerName: 'Marvin McKinney',
        phoneNumber: '+12222222222',
        displayStatus: 'COMPLETED',
        actionSummary: callActionSummary,
        detailsPath: `/api/v1/call-intelligence/${callRecording._id}/details?sourceType=CALL_TRANSCRIPT`,
      }),
      expect.objectContaining({
        kind: CallIntelligenceItemKind.MEETING,
        sourceId: meeting._id,
        title: 'Project review',
        source: {
          type: AiProposalSourceType.GOOGLE_MEET,
          id: meeting._id,
        },
        detailsPath: `/api/v1/call-intelligence/${meeting._id}/details?sourceType=GOOGLE_MEET`,
      }),
    ]);
    expect(meetingBots.find).toHaveBeenCalledWith({
      organizationId: '66cc9bdfa847ea856c7b4199',
      status: { $ne: MeetingBotStatus.SCHEDULED },
      $or: [
        { recordingId: { $type: 'string', $regex: /\S/ } },
        { transcriptId: { $type: 'string', $regex: /\S/ } },
        { transcriptCompletedAt: { $type: 'date' } },
      ],
    });
    expect(meetingBots.countDocuments).toHaveBeenCalledWith({
      organizationId: '66cc9bdfa847ea856c7b4199',
      status: { $ne: MeetingBotStatus.SCHEDULED },
      $or: [
        { recordingId: { $type: 'string', $regex: /\S/ } },
        { transcriptId: { $type: 'string', $regex: /\S/ } },
        { transcriptCompletedAt: { $type: 'date' } },
      ],
    });
  });

  it('does not expose an approved scheduled meeting as call intelligence', async () => {
    const scheduledMeeting = {
      _id: '66cc9bdfa847ea856c7b4104',
      platform: 'GOOGLE_MEET',
      status: MeetingBotStatus.SCHEDULED,
      recordingId: '',
      transcriptId: '',
      joinAt: new Date('2026-10-10T05:24:00.000Z'),
      createdAt: new Date('2026-10-09T05:25:53.351Z'),
    };
    const service = new CallIntelligenceService(
      {
        find: jest.fn().mockReturnValue(listQueryResult([scheduledMeeting])),
        countDocuments: jest.fn().mockReturnValue(countQueryResult(0)),
      } as never,
      {} as never,
      {
        aggregate: jest
          .fn()
          .mockReturnValueOnce({ exec: jest.fn().mockResolvedValue([]) })
          .mockReturnValueOnce({ exec: jest.fn().mockResolvedValue([]) }),
      } as never,
      {} as never,
      {
        find: jest.fn().mockReturnValue(listQueryResult([])),
        countDocuments: jest.fn().mockReturnValue(countQueryResult(0)),
        aggregate: jest.fn().mockReturnValue({
          exec: jest.fn().mockResolvedValue([]),
        }),
      } as never,
      {} as never,
      { find: jest.fn().mockReturnValue(queryResult([])) } as never,
      {} as never,
      {
        summarizeSources: jest.fn().mockResolvedValue(new Map()),
      } as never,
      {} as never,
      { listActiveSummaries: jest.fn().mockResolvedValue([]) } as never,
      {} as never,
      commercialContextMock() as never,
    );

    const result = await service.list('66cc9bdfa847ea856c7b4199', {
      page: 1,
      limit: 20,
    });

    expect(result.items).toEqual([]);
    expect(result.total).toBe(0);
  });

  it('aggregates call metadata, lightweight transcript state, analysis and actions', async () => {
    const recordingQuery = queryResult({
      _id: '66cc9bdfa847ea856c7b41d2',
      callSid: 'CA123',
      recordingSid: 'RE123',
      recordingStatus: 'completed',
      recordingDuration: 75,
      aiStatus: 'COMPLETED',
      localFilePath: 'recordings/RE123.wav',
      transcriptText: 'hidden by projection',
    });
    const callQuery = queryResult({
      callSid: 'CA123',
      direction: 'OUTBOUND',
      status: 'COMPLETED',
      fromNumber: '+10000000000',
      toNumber: '+12222222222',
    });
    const sourceAnalyses = {
      findBySource: jest.fn().mockResolvedValue({
        _id: '66cc9bdfa847ea856c7b41d3',
        summary: {
          text_summary: 'Follow-up requested.',
          bullet_point: ['Send the quotation before the meeting.'],
        },
        overallConfidence: 0.9,
      }),
    };
    const actions = {
      getActionCenter: jest.fn().mockResolvedValue({
        priorityTasks: [],
        meetingSchedules: [],
      }),
    };
    const service = new CallIntelligenceService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { findOne: jest.fn().mockReturnValue(recordingQuery) } as never,
      { findOne: jest.fn().mockReturnValue(callQuery) } as never,
      {} as never,
      sourceAnalyses as unknown as SourceAnalysesRepository,
      actions as unknown as AiActionsService,
      {} as never,
      {} as never,
      {} as never,
      commercialContextMock() as never,
    );

    const result = await service.getDetails(
      '66cc9bdfa847ea856c7b41d1',
      '66cc9bdfa847ea856c7b41d2',
      {
        sourceType: AiProposalSourceType.CALL_AUDIO,
        taskLimit: 4,
        meetingLimit: 4,
        includeTranscript: false,
      },
    );

    expect(result).toEqual(
      expect.objectContaining({
        metadata: expect.objectContaining({
          kind: 'CALL',
          durationSeconds: 75,
        }),
        transcript: expect.objectContaining({ included: false }),
        analysis: expect.objectContaining({
          summary: {
            text_summary: 'Follow-up requested.',
            bullet_point: ['Send the quotation before the meeting.'],
          },
        }),
        extensions: { crm: unavailableCrmContext },
      }),
    );
    expect(actions.getActionCenter).toHaveBeenCalledWith(
      '66cc9bdfa847ea856c7b41d1',
      '66cc9bdfa847ea856c7b41d2',
      expect.objectContaining({
        sourceType: AiProposalSourceType.CALL_TRANSCRIPT,
        status: undefined,
      }),
    );
    expect(sourceAnalyses.findBySource).toHaveBeenCalledWith(
      '66cc9bdfa847ea856c7b41d1',
      {
        type: AiProposalSourceType.CALL_TRANSCRIPT,
        id: '66cc9bdfa847ea856c7b41d2',
      },
    );
  });

  it('returns a user message with its analysis and actions', async () => {
    const sourceId = '66cc9bdfa847ea856c7b41d2';
    const actions = {
      getActionCenter: jest.fn().mockResolvedValue({
        status: 'ALL',
        priorityTasks: [],
        meetingSchedules: [{ id: 'proposal-1' }],
      }),
    };
    const service = new CallIntelligenceService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { findBySource: jest.fn().mockResolvedValue(null) } as never,
      actions as unknown as AiActionsService,
      {} as never,
      {} as never,
      {
        getIntelligenceSource: jest.fn().mockResolvedValue({
          id: sourceId,
          conversationId: '66cc9bdfa847ea856c7b41d3',
          senderId: '66cc9bdfa847ea856c7b41d4',
          senderType: 'USER',
          type: 'TEXT',
          content: 'Schedule a meeting with Amit.',
          attachmentCount: 0,
          processingStatus: 'COMPLETED',
          createdAt: new Date('2026-10-12T05:45:21.862Z'),
        }),
      } as never,
      commercialContextMock() as never,
    );

    const result = await service.getDetails(
      '66cc9bdfa847ea856c7b41d1',
      sourceId,
      {
        sourceType: AiProposalSourceType.USER_MESSAGE,
        taskLimit: 4,
        meetingLimit: 4,
        includeTranscript: false,
      },
    );

    expect(result).toEqual(
      expect.objectContaining({
        source: { type: AiProposalSourceType.USER_MESSAGE, id: sourceId },
        metadata: expect.objectContaining({
          kind: 'MESSAGE',
          processingStatus: 'COMPLETED',
        }),
        message: expect.objectContaining({
          content: 'Schedule a meeting with Amit.',
        }),
        audio: { available: false, downloadPath: null },
        actions: expect.objectContaining({
          meetingSchedules: [{ id: 'proposal-1' }],
        }),
      }),
    );
    expect(actions.getActionCenter).toHaveBeenCalledWith(
      '66cc9bdfa847ea856c7b41d1',
      sourceId,
      expect.objectContaining({
        sourceType: AiProposalSourceType.USER_MESSAGE,
      }),
    );
  });

  it('escapes AI text in the downloadable HTML report', () => {
    const service = new CallIntelligenceService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      commercialContextMock() as never,
    );
    const report = service.createReport(
      {
        source: {
          type: AiProposalSourceType.GOOGLE_MEET,
          id: '66cc9bdfa847ea856c7b41d2',
        },
        metadata: {},
        audio: {},
        transcript: {},
        analysis: { summary: '<script>alert(1)</script>' },
        actions: {},
        extensions: { crm: null },
      } as never,
      'html',
    );

    expect(report.content.toString('utf8')).toContain(
      '&lt;script&gt;alert(1)&lt;/script&gt;',
    );
    expect(report.content.toString('utf8')).toContain('Source Details');
    expect(report.content.toString('utf8')).toContain('Transcript');
    expect(report.content.toString('utf8')).toContain('Proposed Actions');
    expect(report.content.toString('utf8')).not.toContain(
      '<script>alert(1)</script>',
    );
  });
});
