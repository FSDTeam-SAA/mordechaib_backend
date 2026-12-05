import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model } from 'mongoose';
import path from 'path';
import { stat } from 'fs/promises';
import {
  AiProposalSource,
  AiProposalSourceType,
} from '../../database/schemas/ai-action-proposal.schema';
import { CallLog } from '../../database/schemas/call-log.schema';
import { CallRecording } from '../../database/schemas/call-recording.schema';
import { MeetingBot } from '../../database/schemas/meeting-bot.schema';
import { MeetingTranscript } from '../../database/schemas/meeting-transcript.schema';
import { PlatformMeeting } from '../../database/schemas/platform-meeting.schema';
import { ZoomMeeting } from '../../database/schemas/zoom-meeting.schema';
import { ZoomMeetingTranscript } from '../../database/schemas/zoom-meeting-transcript.schema';
import { MeetingBotStatus } from '../../common/enums/meeting-bot-status.enum';
import {
  aiActionSourceKey,
  createEmptyAiActionSourceSummary,
} from '../../common/helpers/ai-action-source.helper';
import { AiActionsService } from '../ai-actions/ai-actions.service';
import { ContactsService } from '../contacts/contacts.service';
import { ContactCommercialContextService } from '../contacts/contact-commercial-context.service';
import { MessagesService } from '../messages/messages.service';
import { CloudinaryMessageAttachmentStorage } from '../messages/storage/cloudinary-message-attachment.storage';
import { SourceAnalysesRepository } from '../source-analyses/source-analyses.repository';
import { GetCallIntelligenceQueryDto } from './dto/get-call-intelligence-query.dto';
import {
  CallIntelligenceItemKind,
  ListCallIntelligenceQueryDto,
} from './dto/list-call-intelligence-query.dto';
import { aiAnalysisSummaryText } from '../../common/helpers/ai-analysis-summary.helper';

type LeanRecord = Record<string, unknown> & { _id: unknown };

type CallIntelligenceListItem = {
  source: AiProposalSource;
  sourceId: string;
  kind: CallIntelligenceItemKind;
  title: string;
  platform?: string;
  status?: unknown;
  aiStatus?: unknown;
  direction?: unknown;
  fromNumber?: unknown;
  toNumber?: unknown;
  contactId?: string;
  callerName?: string;
  phoneNumber?: string;
  displayStatus?: string;
  occurredAt?: unknown;
  durationSeconds?: unknown;
  botName?: unknown;
  transcriptAvailable: boolean;
  audioAvailable: boolean;
  createdAt?: unknown;
  detailsPath: string;
};

export type CallAudioResult =
  | { filePath: string; size: number; filename: string; contentType: string }
  | { downloadUrl: string; filename: string; contentType: string };

@Injectable()
export class CallIntelligenceService {
  constructor(
    @InjectModel(MeetingBot.name)
    private readonly meetingBots: Model<MeetingBot>,
    @InjectModel(MeetingTranscript.name)
    private readonly meetingTranscripts: Model<MeetingTranscript>,
    @InjectModel(ZoomMeeting.name)
    private readonly legacyZoomMeetings: Model<ZoomMeeting>,
    @InjectModel(ZoomMeetingTranscript.name)
    private readonly legacyZoomTranscripts: Model<ZoomMeetingTranscript>,
    @InjectModel(CallRecording.name)
    private readonly callRecordings: Model<CallRecording>,
    @InjectModel(CallLog.name)
    private readonly callLogs: Model<CallLog>,
    @InjectModel(PlatformMeeting.name)
    private readonly platformMeetings: Model<PlatformMeeting>,
    private readonly sourceAnalyses: SourceAnalysesRepository,
    private readonly aiActions: AiActionsService,
    private readonly cloudinaryStorage: CloudinaryMessageAttachmentStorage,
    private readonly contacts: ContactsService,
    private readonly messages: MessagesService,
    private readonly commercialContext: ContactCommercialContextService,
  ) {}

  async list(organizationId: string, query: ListCallIntelligenceQueryDto) {
    const includeCalls =
      (!query.kind || query.kind === CallIntelligenceItemKind.CALL) &&
      (!query.sourceType ||
        query.sourceType === AiProposalSourceType.CALL_TRANSCRIPT);
    const includeGoogleMeet =
      (!query.kind || query.kind === CallIntelligenceItemKind.MEETING) &&
      (!query.sourceType ||
        query.sourceType === AiProposalSourceType.GOOGLE_MEET);
    const includeZoom =
      (!query.kind || query.kind === CallIntelligenceItemKind.MEETING) &&
      (!query.sourceType ||
        query.sourceType === AiProposalSourceType.ZOOM_MEETING);
    const offset = (query.page - 1) * query.limit;
    const sourceLimit = offset + query.limit;
    const meetingSourceFilter = this.meetingSourceFilter(
      organizationId,
      includeGoogleMeet,
      includeZoom,
    );

    const [
      recordings,
      meetings,
      legacyZoomMeetings,
      callTotal,
      meetingTotal,
      legacyZoomTotal,
    ] = await Promise.all([
      includeCalls
        ? this.listDocuments(
            this.callRecordings,
            { organizationId },
            sourceLimit,
          )
        : Promise.resolve([]),
      includeGoogleMeet || includeZoom
        ? this.listDocuments(this.meetingBots, meetingSourceFilter, sourceLimit)
        : Promise.resolve([]),
      includeZoom
        ? this.listLegacyZoomDocuments(organizationId, sourceLimit)
        : Promise.resolve([]),
      includeCalls
        ? this.countDocuments(this.callRecordings, { organizationId })
        : Promise.resolve(0),
      includeGoogleMeet || includeZoom
        ? this.countDocuments(this.meetingBots, meetingSourceFilter)
        : Promise.resolve(0),
      includeZoom
        ? this.countLegacyZoomDocuments(organizationId)
        : Promise.resolve(0),
    ]);

    const callSids = recordings
      .map((recording) => recording.callSid)
      .filter((value): value is string => typeof value === 'string');
    const platformMeetingIds = meetings
      .map((meeting) => this.stringMetadataValue(meeting, 'platformMeetingId'))
      .filter((value): value is string => Boolean(value));
    const [calls, connectedMeetings] = await Promise.all([
      callSids.length
        ? this.callLogs
            .find({ organizationId, callSid: { $in: callSids } })
            .lean()
            .exec()
        : Promise.resolve([]),
      platformMeetingIds.length
        ? this.platformMeetings
            .find({ organizationId, _id: { $in: platformMeetingIds } })
            .lean()
            .exec()
        : Promise.resolve([]),
    ]);
    const callsBySid = new Map(
      (calls as unknown as LeanRecord[]).map((call) => [call.callSid, call]),
    );
    const connectedMeetingsById = new Map(
      (connectedMeetings as unknown as LeanRecord[]).map((meeting) => [
        String(meeting._id),
        meeting,
      ]),
    );

    const pageItems = [
      ...recordings.map((recording) =>
        this.callListItem(recording, callsBySid.get(recording.callSid)),
      ),
      ...meetings
        .filter((meeting) => this.isMeetingIntelligenceSource(meeting))
        .map((meeting) =>
          this.meetingListItem(
            meeting,
            connectedMeetingsById.get(
              this.stringMetadataValue(meeting, 'platformMeetingId') || '',
            ),
            false,
          ),
        ),
      ...legacyZoomMeetings.map((meeting) =>
        this.meetingListItem(meeting, undefined, true),
      ),
    ]
      .sort((left, right) => this.listItemTime(right) - this.listItemTime(left))
      .slice(offset, offset + query.limit);
    const total = callTotal + meetingTotal + legacyZoomTotal;
    const contactIds = pageItems
      .map((item) => item.contactId)
      .filter((id): id is string => Boolean(id));
    const [contactRows, actionSummaries, callMetrics] = await Promise.all([
      this.contacts.listActiveSummaries(organizationId, contactIds),
      this.aiActions.summarizeSources(
        organizationId,
        pageItems.map((item) => item.source),
      ),
      includeCalls
        ? this.callListMetrics(organizationId)
        : Promise.resolve({
            aiProcessedCalls: 0,
            averageCallDurationSeconds: null,
          }),
    ]);
    const contactsById = new Map(
      contactRows.map((contact) => [contact.id, contact]),
    );
    const items = pageItems.map((item) => {
      const contact = item.contactId
        ? contactsById.get(item.contactId)
        : undefined;
      return {
        ...item,
        ...(contact?.name ? { callerName: contact.name } : {}),
        ...(contact?.phone && !item.phoneNumber
          ? { phoneNumber: contact.phone }
          : {}),
        actionSummary:
          actionSummaries.get(aiActionSourceKey(item.source)) ||
          createEmptyAiActionSourceSummary(),
      };
    });

    return {
      summary: {
        totalSources: total,
        totalCalls: callTotal,
        totalMeetings: meetingTotal + legacyZoomTotal,
        aiProcessedCalls: callMetrics.aiProcessedCalls,
        averageCallDurationSeconds: callMetrics.averageCallDurationSeconds,
        aiAutoAnsweredCalls: {
          available: false,
          value: null,
          reason:
            'The current call model does not persist whether a call was auto-answered by AI.',
        },
      },
      items,
      total,
      page: query.page,
      limit: query.limit,
      pages: Math.ceil(total / query.limit),
    };
  }

  async getDetails(
    organizationId: string,
    sourceId: string,
    query: GetCallIntelligenceQueryDto,
  ) {
    this.assertSourceId(sourceId);
    const source = { type: query.sourceType, id: sourceId };
    const intelligenceSource = this.canonicalIntelligenceSource(source);
    const [media, storedAnalysis, actions] = await Promise.all([
      this.getSourceMedia(organizationId, source, query.includeTranscript),
      this.sourceAnalyses.findBySource(organizationId, intelligenceSource),
      this.aiActions.getActionCenter(organizationId, sourceId, {
        status: query.status,
        sourceType: intelligenceSource.type,
        taskLimit: query.taskLimit,
        meetingLimit: query.meetingLimit,
      }),
    ]);
    const analysis = storedAnalysis
      ? this.withPublicSummary(
          this.publicDocument(storedAnalysis as unknown as LeanRecord),
        )
      : null;
    const crm = await this.commercialContext.resolve(
      organizationId,
      this.commercialReference(media.metadata),
    );
    return {
      source,
      metadata: media.metadata,
      audio: media.audio,
      transcript: media.transcript,
      ...('message' in media ? { message: media.message } : {}),
      analysis,
      actions,
      extensions: {
        crm,
      },
    };
  }

  async getCallAudio(
    organizationId: string,
    sourceId: string,
    sourceType: AiProposalSourceType,
  ): Promise<CallAudioResult> {
    if (
      ![
        AiProposalSourceType.CALL_AUDIO,
        AiProposalSourceType.CALL_TRANSCRIPT,
      ].includes(sourceType)
    ) {
      throw new BadRequestException(
        'Use the meeting-bots audio endpoint for meeting sources',
      );
    }
    this.assertSourceId(sourceId);
    const recording = await this.callRecordings
      .findOne({ _id: sourceId, organizationId })
      .select('+localFilePath')
      .lean()
      .exec();
    if (!recording) {
      throw new NotFoundException('Call audio is not available');
    }
    if (recording.localFilePath) {
      const filePath = path.resolve(recording.localFilePath);
      try {
        const fileStat = await stat(filePath);
        if (fileStat.isFile()) {
          return {
            filePath,
            size: fileStat.size,
            filename: `${recording.recordingSid}${path.extname(filePath) || '.wav'}`,
            contentType: this.audioContentType(filePath),
          };
        }
      } catch {
        // A worker or API instance may not share the webhook's local disk.
      }
    }
    if (
      recording.storageProvider === 'CLOUDINARY' &&
      recording.storageKey &&
      recording.storageResourceType &&
      recording.storageDeliveryType &&
      recording.storageFormat
    ) {
      const signed = await this.cloudinaryStorage.getDownload(
        {
          storageKey: recording.storageKey,
          storageAssetId: recording.storageAssetId,
          storageResourceType: recording.storageResourceType,
          storageDeliveryType: recording.storageDeliveryType,
          storageFormat: recording.storageFormat,
        },
        'inline',
      );
      return {
        downloadUrl: signed.downloadUrl,
        filename: `${recording.recordingSid}.${recording.storageFormat}`,
        contentType: this.audioContentType(
          `${recording.recordingSid}.${recording.storageFormat}`,
        ),
      };
    }
    throw new NotFoundException('Call audio file is not available');
  }

  createReport(
    details: Awaited<ReturnType<CallIntelligenceService['getDetails']>>,
    format: 'html' | 'json',
  ) {
    if (format === 'json') {
      return {
        content: Buffer.from(JSON.stringify(details, null, 2), 'utf8'),
        contentType: 'application/json; charset=utf-8',
        extension: 'json',
      };
    }
    const analysis = details.analysis as Record<string, unknown> | null;
    const actions = details.actions as Record<string, unknown>;
    const message = 'message' in details ? details.message : undefined;
    const summary = analysis?.summary as
      | { text_summary?: unknown; bullet_point?: unknown }
      | undefined;
    const summaryText = aiAnalysisSummaryText(summary) || 'Not available';
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>Call Intelligence Report</title><style>body{font:14px Arial,sans-serif;color:#172033;max-width:960px;margin:40px auto;line-height:1.5}h1,h2{color:#172554}section{margin:24px 0;padding:18px;border:1px solid #dbe3f0;border-radius:10px}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f6f8fc;padding:14px;border-radius:8px}</style></head><body><h1>Call Intelligence Report</h1><p>Source: ${this.escapeHtml(details.source.type)} / ${this.escapeHtml(details.source.id)}</p><section><h2>Summary</h2><p>${this.escapeHtml(summaryText)}</p></section><section><h2>Source Details</h2><pre>${this.escapeHtml(JSON.stringify(details.metadata || {}, null, 2))}</pre></section>${message ? `<section><h2>Message</h2><pre>${this.escapeHtml(JSON.stringify(message, null, 2))}</pre></section>` : ''}<section><h2>Transcript</h2><pre>${this.escapeHtml(JSON.stringify(details.transcript || {}, null, 2))}</pre></section><section><h2>Analysis</h2><pre>${this.escapeHtml(JSON.stringify(analysis || {}, null, 2))}</pre></section><section><h2>Proposed Actions</h2><pre>${this.escapeHtml(JSON.stringify(actions, null, 2))}</pre></section></body></html>`;
    return {
      content: Buffer.from(html, 'utf8'),
      contentType: 'text/html; charset=utf-8',
      extension: 'html',
    };
  }

  private async getSourceMedia(
    organizationId: string,
    source: AiProposalSource,
    includeTranscript: boolean,
  ) {
    if (
      source.type === AiProposalSourceType.CALL_AUDIO ||
      source.type === AiProposalSourceType.CALL_TRANSCRIPT
    ) {
      return this.getCallMedia(organizationId, source, includeTranscript);
    }
    if (source.type === AiProposalSourceType.USER_MESSAGE) {
      return this.getUserMessageMedia(organizationId, source);
    }
    return this.getMeetingMedia(organizationId, source, includeTranscript);
  }

  private async getUserMessageMedia(
    organizationId: string,
    source: AiProposalSource,
  ) {
    const message = await this.messages.getIntelligenceSource(
      organizationId,
      source.id,
    );

    return {
      metadata: {
        kind: 'MESSAGE',
        conversationId: message.conversationId,
        senderId: message.senderId,
        senderType: message.senderType,
        messageType: message.type,
        processingStatus: message.processingStatus,
        occurredAt: message.createdAt,
        attachmentCount: message.attachmentCount,
      },
      message: {
        available: true,
        content: message.content,
        type: message.type,
        senderType: message.senderType,
        processingStatus: message.processingStatus,
      },
      audio: {
        available: false,
        downloadPath: null,
      },
      transcript: {
        available: false,
        included: false,
        text: null,
        segments: [],
      },
    };
  }

  private listDocuments<T>(
    model: Model<T>,
    filter: Record<string, unknown>,
    limit: number,
  ): Promise<LeanRecord[]> {
    return model
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit)
      .lean()
      .exec() as unknown as Promise<LeanRecord[]>;
  }

  private countDocuments<T>(model: Model<T>, filter: Record<string, unknown>) {
    return model.countDocuments(filter).exec();
  }

  private async callListMetrics(organizationId: string) {
    const result = await this.callRecordings
      .aggregate<{
        aiProcessedCalls: number;
        averageCallDurationSeconds: number | null;
      }>([
        { $match: { organizationId } },
        {
          $group: {
            _id: null,
            aiProcessedCalls: {
              $sum: { $cond: [{ $eq: ['$aiStatus', 'COMPLETED'] }, 1, 0] },
            },
            averageCallDurationSeconds: {
              $avg: {
                $convert: {
                  input: '$recordingDuration',
                  to: 'double',
                  onError: null,
                  onNull: null,
                },
              },
            },
          },
        },
      ])
      .exec();
    const metrics = result[0];
    return {
      aiProcessedCalls: metrics?.aiProcessedCalls || 0,
      averageCallDurationSeconds:
        typeof metrics?.averageCallDurationSeconds === 'number'
          ? Number(metrics.averageCallDurationSeconds.toFixed(2))
          : null,
    };
  }

  private listLegacyZoomDocuments(
    organizationId: string,
    limit: number,
  ): Promise<LeanRecord[]> {
    return this.legacyZoomMeetings
      .aggregate([
        { $match: { organizationId } },
        {
          $lookup: {
            from: 'meeting_bots',
            localField: '_id',
            foreignField: '_id',
            as: 'modernMeeting',
          },
        },
        { $match: { modernMeeting: { $eq: [] } } },
        { $unset: 'modernMeeting' },
        { $sort: { createdAt: -1, _id: -1 } },
        { $limit: limit },
      ])
      .exec() as unknown as Promise<LeanRecord[]>;
  }

  private async countLegacyZoomDocuments(organizationId: string) {
    const result = await this.legacyZoomMeetings
      .aggregate([
        { $match: { organizationId } },
        {
          $lookup: {
            from: 'meeting_bots',
            localField: '_id',
            foreignField: '_id',
            as: 'modernMeeting',
          },
        },
        { $match: { modernMeeting: { $eq: [] } } },
        { $count: 'total' },
      ])
      .exec();
    return result[0]?.total || 0;
  }

  private callListItem(
    recording: LeanRecord,
    call?: LeanRecord,
  ): CallIntelligenceListItem {
    const source: AiProposalSource = {
      type: AiProposalSourceType.CALL_TRANSCRIPT,
      id: String(recording._id),
    };
    const fromNumber = call?.fromNumber;
    const toNumber = call?.toNumber;
    return {
      source,
      sourceId: source.id,
      kind: CallIntelligenceItemKind.CALL,
      title:
        typeof fromNumber === 'string' && typeof toNumber === 'string'
          ? `${fromNumber} to ${toNumber}`
          : `Call ${String(recording.recordingSid || recording._id)}`,
      status: call?.status ?? recording.recordingStatus,
      aiStatus: recording.aiStatus,
      direction: call?.direction,
      fromNumber,
      toNumber,
      contactId:
        typeof call?.contactId === 'string' ? call.contactId : undefined,
      phoneNumber: this.callPartyNumber(call),
      displayStatus: this.callDisplayStatus(call),
      occurredAt: call?.startedAt ?? recording.createdAt,
      durationSeconds: call?.durationSeconds ?? recording.recordingDuration,
      transcriptAvailable: recording.aiStatus === 'COMPLETED',
      audioAvailable: Boolean(recording.localFilePath || recording.storageKey),
      createdAt: recording.createdAt,
      detailsPath: this.detailsPath(source),
    };
  }

  private meetingListItem(
    meeting: LeanRecord,
    connectedMeeting?: LeanRecord,
    legacy = false,
  ): CallIntelligenceListItem {
    const platform = legacy ? 'ZOOM' : String(meeting.platform || 'ZOOM');
    const source: AiProposalSource = {
      type:
        platform === 'GOOGLE_MEET'
          ? AiProposalSourceType.GOOGLE_MEET
          : AiProposalSourceType.ZOOM_MEETING,
      id: String(meeting._id),
    };
    return {
      source,
      sourceId: source.id,
      kind: CallIntelligenceItemKind.MEETING,
      title:
        (typeof connectedMeeting?.title === 'string' &&
          connectedMeeting.title) ||
        (typeof meeting.botName === 'string' && meeting.botName) ||
        `${platform === 'GOOGLE_MEET' ? 'Google Meet' : 'Zoom'} meeting`,
      platform,
      status: meeting.status,
      displayStatus:
        typeof meeting.status === 'string' ? meeting.status : undefined,
      occurredAt:
        meeting.transcriptCompletedAt || meeting.joinAt || meeting.createdAt,
      durationSeconds:
        typeof connectedMeeting?.durationMinutes === 'number'
          ? connectedMeeting.durationMinutes * 60
          : undefined,
      botName: meeting.botName,
      transcriptAvailable: Boolean(
        meeting.transcriptId || meeting.transcriptCompletedAt,
      ),
      audioAvailable: !legacy && Boolean(meeting.recordingId),
      createdAt: meeting.createdAt,
      detailsPath: this.detailsPath(source),
    };
  }

  private stringMetadataValue(record: LeanRecord, key: string) {
    if (!record.metadata || typeof record.metadata !== 'object') return;
    const value = (record.metadata as Record<string, unknown>)[key];
    return typeof value === 'string' ? value : undefined;
  }

  private detailsPath(source: AiProposalSource) {
    return `/api/v1/call-intelligence/${source.id}/details?sourceType=${source.type}`;
  }

  private listItemTime(item: CallIntelligenceListItem) {
    const date = new Date(String(item.occurredAt || item.createdAt || 0));
    return Number.isNaN(date.getTime()) ? 0 : date.getTime();
  }

  private callPartyNumber(call?: LeanRecord) {
    if (!call) return undefined;
    const value =
      call.direction === 'INBOUND' ? call.fromNumber : call.toNumber;
    return typeof value === 'string' ? value : undefined;
  }

  private canonicalIntelligenceSource(
    source: AiProposalSource,
  ): AiProposalSource {
    return source.type === AiProposalSourceType.CALL_AUDIO
      ? { ...source, type: AiProposalSourceType.CALL_TRANSCRIPT }
      : source;
  }

  private callDisplayStatus(call?: LeanRecord) {
    if (!call || typeof call.status !== 'string') return undefined;
    const status = call.status.toUpperCase();
    if (call.direction === 'INBOUND' && status === 'COMPLETED') {
      return 'RECEIVED';
    }
    if (
      call.direction === 'INBOUND' &&
      ['FAILED', 'BUSY', 'NO_ANSWER', 'CANCELED'].includes(status)
    ) {
      return 'MISSED_CALL';
    }
    return status;
  }

  /**
   * Scheduled bots belong to Calendar/Upcoming Meetings, not Call
   * Intelligence. A bot becomes an intelligence source only after Recall has
   * produced recording or transcript evidence for the completed meeting.
   */
  private meetingSourceFilter(
    organizationId: string,
    includeGoogleMeet: boolean,
    includeZoom: boolean,
  ) {
    return {
      organizationId,
      ...(includeGoogleMeet && includeZoom
        ? {}
        : { platform: includeGoogleMeet ? 'GOOGLE_MEET' : 'ZOOM' }),
      status: { $ne: MeetingBotStatus.SCHEDULED },
      $or: [
        { recordingId: { $type: 'string', $regex: /\S/ } },
        { transcriptId: { $type: 'string', $regex: /\S/ } },
        { transcriptCompletedAt: { $type: 'date' } },
      ],
    };
  }

  private isMeetingIntelligenceSource(meeting: LeanRecord) {
    if (meeting.status === MeetingBotStatus.SCHEDULED) return false;
    return Boolean(
      this.nonEmptyString(meeting.recordingId) ||
      this.nonEmptyString(meeting.transcriptId) ||
      this.validDate(meeting.transcriptCompletedAt),
    );
  }

  private nonEmptyString(value: unknown) {
    return typeof value === 'string' && value.trim().length > 0;
  }

  private validDate(value: unknown) {
    if (!(value instanceof Date)) return false;
    return !Number.isNaN(value.getTime());
  }

  private async getCallMedia(
    organizationId: string,
    source: AiProposalSource,
    includeTranscript: boolean,
  ) {
    const recording = await this.callRecordings
      .findOne({ _id: source.id, organizationId })
      .select(includeTranscript ? '+transcriptText' : '-transcriptText')
      .lean()
      .exec();
    if (!recording) throw new NotFoundException('Call recording not found');
    const call = await this.callLogs
      .findOne({ organizationId, callSid: recording.callSid })
      .lean()
      .exec();
    return {
      metadata: {
        kind: 'CALL',
        direction: call?.direction,
        status: call?.status,
        fromNumber: call?.fromNumber,
        toNumber: call?.toNumber,
        occurredAt: call?.startedAt,
        endedAt: call?.endedAt,
        durationSeconds: call?.durationSeconds ?? recording.recordingDuration,
        contactId: call?.contactId,
        phoneNumber: this.callPartyNumber(
          call as unknown as LeanRecord | undefined,
        ),
        recordingStatus: recording.recordingStatus,
        aiStatus: recording.aiStatus,
        transcriptionProvider: recording.transcriptionProvider,
        transcriptionStatus: recording.transcriptionStatus,
        transcriptionError: recording.transcriptionError,
      },
      audio: {
        available: Boolean(recording.localFilePath || recording.storageKey),
        downloadPath: `/api/v1/call-intelligence/${source.id}/audio?sourceType=${source.type}`,
      },
      transcript: {
        available:
          recording.aiStatus === 'COMPLETED' &&
          (!includeTranscript || Boolean(recording.transcriptText)),
        included: includeTranscript,
        text: includeTranscript ? recording.transcriptText : undefined,
        segments: includeTranscript ? recording.transcriptSegments || [] : [],
      },
    };
  }

  private async getMeetingMedia(
    organizationId: string,
    source: AiProposalSource,
    includeTranscript: boolean,
  ) {
    const platform =
      source.type === AiProposalSourceType.GOOGLE_MEET ? 'GOOGLE_MEET' : 'ZOOM';
    const meeting = await this.meetingBots
      .findOne({ _id: source.id, organizationId, platform })
      .lean()
      .exec();
    if (meeting) {
      const platformMeetingId =
        meeting.metadata &&
        typeof meeting.metadata.platformMeetingId === 'string'
          ? meeting.metadata.platformMeetingId
          : undefined;
      const [transcript, connectedMeeting] = await Promise.all([
        this.meetingTranscript(
          this.meetingTranscripts,
          organizationId,
          source.id,
          includeTranscript,
        ),
        platformMeetingId
          ? this.platformMeetings
              .findOne({ _id: platformMeetingId, organizationId })
              .lean()
              .exec()
          : Promise.resolve(null),
      ]);
      return this.meetingMediaResponse(
        source,
        meeting,
        transcript,
        false,
        connectedMeeting,
      );
    }
    if (source.type === AiProposalSourceType.ZOOM_MEETING) {
      const legacy = await this.legacyZoomMeetings
        .findOne({ _id: source.id, organizationId })
        .lean()
        .exec();
      if (legacy) {
        const transcript = await this.meetingTranscript(
          this.legacyZoomTranscripts,
          organizationId,
          source.id,
          includeTranscript,
        );
        return this.meetingMediaResponse(
          source,
          legacy,
          transcript,
          true,
          null,
        );
      }
    }
    throw new NotFoundException('Meeting source not found');
  }

  private async meetingTranscript(
    model: Model<MeetingTranscript> | Model<ZoomMeetingTranscript>,
    organizationId: string,
    meetingId: string,
    includeTranscript: boolean,
  ) {
    const transcriptModel = model as unknown as Model<MeetingTranscript>;
    return transcriptModel
      .findOne({ organizationId, meetingId })
      .select(includeTranscript ? '' : '-transcriptText -segments')
      .lean()
      .exec();
  }

  private meetingMediaResponse(
    source: AiProposalSource,
    meeting: Record<string, unknown>,
    transcript: Record<string, unknown> | null,
    legacy: boolean,
    connectedMeeting: Record<string, unknown> | null,
  ) {
    return {
      metadata: {
        kind: 'MEETING',
        platform: meeting.platform || 'ZOOM',
        status: meeting.status,
        title: connectedMeeting?.title,
        agenda: connectedMeeting?.agenda,
        occurredAt:
          meeting.transcriptCompletedAt || meeting.joinAt || meeting.createdAt,
        startsAt: connectedMeeting?.startsAt || meeting.joinAt,
        endsAt: connectedMeeting?.endsAt,
        durationMinutes: connectedMeeting?.durationMinutes,
        timezone: connectedMeeting?.timezone,
        invitees: connectedMeeting?.invitees || [],
        contactId: this.singleContactId(connectedMeeting?.contactIds),
        botName: meeting.botName,
        recordingId: meeting.recordingId,
      },
      audio: {
        available: !legacy && Boolean(meeting.recordingId),
        downloadPath: !legacy
          ? `/api/v1/meeting-bots/${source.id}/audio`
          : null,
      },
      transcript: {
        available: Boolean(transcript),
        included: Boolean(transcript?.transcriptText),
        transcriptId: transcript?.transcriptId,
        languageCode: transcript?.languageCode,
        wordCount: transcript?.wordCount,
        text: transcript?.transcriptText,
        segments: transcript?.segments || [],
      },
    };
  }

  private publicDocument(value: LeanRecord) {
    const { _id, __v, ...document } = value;
    void __v;
    return { id: String(_id), ...document };
  }

  /**
   * Keep the details endpoint on the structured summary contract while
   * allowing analyses created before that contract to remain readable.
   */
  private withPublicSummary(document: Record<string, unknown>) {
    const summary = document.summary;
    if (typeof summary === 'string') {
      return {
        ...document,
        summary: { text_summary: summary, bullet_point: [] },
      };
    }
    if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
      return document;
    }
    const value = summary as Record<string, unknown>;
    return {
      ...document,
      summary: {
        ...(typeof value.text_summary === 'string'
          ? { text_summary: value.text_summary }
          : {}),
        bullet_point: Array.isArray(value.bullet_point)
          ? value.bullet_point.filter(
              (point): point is string => typeof point === 'string',
            )
          : [],
      },
    };
  }

  private commercialReference(metadata: Record<string, unknown>) {
    return {
      contactId:
        typeof metadata.contactId === 'string'
          ? metadata.contactId
          : undefined,
      phone:
        typeof metadata.phoneNumber === 'string'
          ? metadata.phoneNumber
          : undefined,
    };
  }

  private singleContactId(value: unknown) {
    if (!Array.isArray(value)) return undefined;
    const contactIds = value.filter(
      (item): item is string => typeof item === 'string',
    );
    return contactIds.length === 1 ? contactIds[0] : undefined;
  }

  private assertSourceId(sourceId: string) {
    if (!isValidObjectId(sourceId)) {
      throw new BadRequestException('sourceId must be a MongoDB ObjectId');
    }
  }

  private audioContentType(filePath: string) {
    const extension = path.extname(filePath).toLowerCase();
    if (extension === '.mp3') return 'audio/mpeg';
    if (extension === '.m4a') return 'audio/mp4';
    if (extension === '.ogg') return 'audio/ogg';
    if (extension === '.webm') return 'audio/webm';
    return 'audio/wav';
  }

  private escapeHtml(value: string) {
    return value.replace(/[&<>"']/g, (character) => {
      const entities: Record<string, string> = {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#039;',
      };
      return entities[character];
    });
  }
}
