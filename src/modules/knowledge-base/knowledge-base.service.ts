import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import crypto from 'crypto';
import { isValidObjectId, Model } from 'mongoose';
import { KnowledgeChunk } from '../../database/schemas/knowledge-chunk.schema';
import {
  KnowledgeDocument,
  KnowledgeDocumentStatus,
} from '../../database/schemas/knowledge-document.schema';
import { AiServiceClient } from '../ai-integration/ai-service.client';
import { SearchKnowledgeDto } from './dto/search-knowledge.dto';
import { User } from '../../database/schemas/user.schema';
import { UserStatus } from '../../common/enums/user-status.enum';

/** At most this many chunks per organization (keeps in-memory ranking fast). */
export const MAX_ORG_CHUNKS = 5_000;
export const MAX_KNOWLEDGE_FILE_BYTES = 15 * 1024 * 1024;
const MAX_PASSAGE_CHARS = 4_000;
const INGEST_TIMEOUT_MS = 180_000;
/** A document still PROCESSING after this long was interrupted (e.g. a deploy). */
const STALE_PROCESSING_MS = 15 * 60_000;

type IngestResponse = {
  documentId?: string;
  embeddingModel?: string;
  dimensions?: number;
  textChars?: number;
  truncated?: boolean;
  chunks?: Array<{ index?: number; text?: string; embedding?: number[] }>;
};

type StoredDocument = KnowledgeDocument & {
  _id: unknown;
  createdAt?: Date;
  updatedAt?: Date;
};

/**
 * Laura's knowledge base. Upload -> the AI service extracts, chunks and
 * embeds the text -> chunks and vectors are stored here -> the AI service
 * searches them (cosine similarity) during a chat turn.
 */
@Injectable()
export class KnowledgeBaseService {
  private readonly logger = new Logger(KnowledgeBaseService.name);

  constructor(
    @InjectModel(KnowledgeDocument.name)
    private readonly documents: Model<KnowledgeDocument>,
    @InjectModel(KnowledgeChunk.name)
    private readonly chunks: Model<KnowledgeChunk>,
    @InjectModel(User.name) private readonly users: Model<User>,
    private readonly ai: AiServiceClient,
    private readonly config: ConfigService,
  ) {}

  async upload(
    organizationId: string,
    userId: string,
    file: Express.Multer.File | undefined,
    title?: string,
  ) {
    if (!file?.buffer?.length) {
      throw new BadRequestException('Attach one document in the "file" field');
    }
    if (file.size > MAX_KNOWLEDGE_FILE_BYTES) {
      throw new BadRequestException('Documents must be 15 MB or smaller');
    }
    await this.failStaleProcessing(organizationId);
    const existingChunks = await this.chunks.countDocuments({ organizationId }).exec();
    if (existingChunks >= MAX_ORG_CHUNKS) {
      throw new ConflictException(
        'The knowledge base is full. Remove a document before adding another.',
      );
    }
    const checksumSha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');
    const duplicate = await this.documents
      .findOne({
        organizationId,
        checksumSha256,
        status: { $ne: KnowledgeDocumentStatus.FAILED },
      })
      .lean()
      .exec();
    if (duplicate) {
      throw new ConflictException('This document is already in the knowledge base');
    }
    const created = await this.documents.create({
      organizationId,
      title: (title?.trim() || this.titleFrom(file.originalname)).slice(0, 200),
      originalName: file.originalname.slice(0, 300),
      mimeType: file.mimetype,
      sizeBytes: file.size,
      checksumSha256,
      status: KnowledgeDocumentStatus.PROCESSING,
      uploadedByUserId: userId,
    });
    const document = created.toObject() as StoredDocument;
    // Extraction and embedding take seconds to minutes: answer now, finish in
    // the background, and let the client poll GET /knowledge-base/documents/:id.
    void this.ingest(document, file.buffer).catch((error: unknown) =>
      this.logger.error(`Knowledge ingest crashed: ${this.message(error)}`),
    );
    return this.toResponse(document);
  }

  async list(organizationId: string) {
    await this.failStaleProcessing(organizationId);
    const items = (await this.documents
      .find({ organizationId })
      .sort({ createdAt: -1 })
      .limit(200)
      .lean()
      .exec()) as StoredDocument[];
    return { items: items.map((item) => this.toResponse(item)) };
  }

  async get(organizationId: string, id: string) {
    const document = await this.find(organizationId, id);
    return this.toResponse(document);
  }

  async remove(organizationId: string, id: string) {
    const document = await this.find(organizationId, id);
    await this.chunks.deleteMany({ organizationId, documentId: String(document._id) }).exec();
    await this.documents.deleteOne({ _id: document._id, organizationId }).exec();
    return { deleted: true, id: String(document._id) };
  }

  /**
   * Top passages for an AI chat turn: cosine similarity between the query
   * vector and every chunk of the organization embedded with the same model.
   */
  async search(organizationId: string, dto: SearchKnowledgeDto) {
    const query = Float32Array.from(dto.embedding);
    const queryNorm = this.norm(query);
    if (!queryNorm) return { items: [] };
    const limit = dto.limit ?? 5;
    // Only READY documents: a chunk of a deleted or half-processed document is never returned.
    const ready = await this.documents
      .find({ organizationId, status: KnowledgeDocumentStatus.READY })
      .select({ title: 1 })
      .lean()
      .exec();
    if (!ready.length) return { items: [] };
    const titles = new Map(ready.map((document) => [String(document._id), document.title]));
    // Rank on the vectors alone, then load the text of the winners only.
    const top: Array<{ score: number; chunkId: unknown }> = [];
    const cursor = this.chunks
      .find({ organizationId, embeddingModel: dto.embeddingModel, documentId: { $in: [...titles.keys()] } })
      .select({ embedding: 1 })
      .limit(MAX_ORG_CHUNKS)
      .lean()
      .cursor();
    for await (const chunk of cursor) {
      const vector = this.vector(chunk.embedding as unknown);
      if (!vector || vector.length !== query.length) continue;
      const score = this.dot(query, vector) / (queryNorm * (this.norm(vector) || 1));
      if (top.length < limit || score > top[top.length - 1].score) {
        top.push({ score, chunkId: chunk._id });
        top.sort((a, b) => b.score - a.score);
        if (top.length > limit) top.pop();
      }
    }
    if (!top.length) return { items: [] };
    const passages = new Map(
      (
        await this.chunks
          .find({ _id: { $in: top.map((item) => item.chunkId) }, organizationId })
          .select({ documentId: 1, index: 1, text: 1 })
          .lean()
          .exec()
      ).map((chunk) => [String(chunk._id), chunk]),
    );
    return {
      items: top.flatMap((item) => {
        const chunk = passages.get(String(item.chunkId));
        if (!chunk) return [];
        return [
          {
            documentId: chunk.documentId,
            documentTitle: titles.get(chunk.documentId) ?? null,
            index: chunk.index,
            text: chunk.text.slice(0, MAX_PASSAGE_CHARS),
            score: Math.round(item.score * 1000) / 1000,
          },
        ];
      }),
    };
  }

  /** Is `userId` an active member of the organization (AI search requester)? */
  async assertActiveRequester(organizationId: string, userId: string) {
    const user = isValidObjectId(userId)
      ? await this.users
          .findOne({ _id: userId, organizationId, status: UserStatus.ACTIVE })
          .select({ _id: 1 })
          .lean()
          .exec()
      : null;
    if (!user) throw new NotFoundException('Active requester not found');
  }

  private async failStaleProcessing(organizationId: string) {
    await this.documents
      .updateMany(
        {
          organizationId,
          status: KnowledgeDocumentStatus.PROCESSING,
          createdAt: { $lt: new Date(Date.now() - STALE_PROCESSING_MS) },
        },
        {
          $set: {
            status: KnowledgeDocumentStatus.FAILED,
            failureMessage: 'Processing was interrupted. Please upload the document again.',
          },
        },
      )
      .exec();
  }

  private async ingest(document: StoredDocument, buffer: Buffer) {
    const documentId = String(document._id);
    try {
      const response = await this.ai.request<IngestResponse>(
        '/api/v1/ai/knowledge/ingest',
        {
          organizationId: document.organizationId,
          documentId,
          fileName: document.originalName,
          mimeType: document.mimeType,
          contentBase64: buffer.toString('base64'),
        },
        { timeoutMs: this.config.get<number>('aiService.knowledgeTimeoutMs', INGEST_TIMEOUT_MS) },
      );
      const model = typeof response?.embeddingModel === 'string' ? response.embeddingModel : '';
      const dimensions = Number(response?.dimensions);
      const rows = (Array.isArray(response?.chunks) ? response.chunks : [])
        .filter(
          (chunk) =>
            Number.isInteger(chunk.index) &&
            typeof chunk.text === 'string' &&
            chunk.text.trim() &&
            Array.isArray(chunk.embedding) &&
            chunk.embedding.length === dimensions &&
            chunk.embedding.every((value) => typeof value === 'number' && Number.isFinite(value)),
        )
        .map((chunk) => ({
          organizationId: document.organizationId,
          documentId,
          index: chunk.index!,
          text: chunk.text!.slice(0, MAX_PASSAGE_CHARS),
          embedding: Buffer.from(Float32Array.from(chunk.embedding!).buffer),
          embeddingModel: model,
        }));
      if (!model || !Number.isInteger(dimensions) || !rows.length) {
        throw new Error('The AI service returned no usable passages for this document');
      }
      // Deleted (or failed as stale) while the AI was working: store nothing.
      const stillProcessing = await this.documents
        .exists({ _id: document._id, status: KnowledgeDocumentStatus.PROCESSING })
        .exec();
      if (!stillProcessing) return;
      const existing = await this.chunks.countDocuments({ organizationId: document.organizationId }).exec();
      if (existing + rows.length > MAX_ORG_CHUNKS) {
        throw new Error(
          `This document has ${rows.length} passages and the knowledge base can hold ${Math.max(0, MAX_ORG_CHUNKS - existing)} more`,
        );
      }
      await this.chunks.deleteMany({ organizationId: document.organizationId, documentId }).exec();
      await this.chunks.insertMany(rows, { ordered: false });
      const finished = await this.documents
        .updateOne(
          { _id: document._id, status: KnowledgeDocumentStatus.PROCESSING },
          {
            $set: {
              status: KnowledgeDocumentStatus.READY,
              chunkCount: rows.length,
              textChars: Number(response.textChars) || 0,
              truncated: response.truncated === true,
              embeddingModel: model,
              dimensions,
            },
            $unset: { failureMessage: 1 },
          },
        )
        .exec();
      if (!finished.matchedCount) {
        // Removed during the insert: drop what was just written.
        await this.chunks.deleteMany({ organizationId: document.organizationId, documentId }).exec();
      }
    } catch (error) {
      this.logger.warn(`Knowledge document ${documentId} failed: ${this.message(error)}`);
      await this.chunks.deleteMany({ organizationId: document.organizationId, documentId }).exec();
      await this.documents
        .updateOne(
          { _id: document._id },
          {
            $set: {
              status: KnowledgeDocumentStatus.FAILED,
              failureMessage: this.friendlyFailure(error),
            },
          },
        )
        .exec();
    }
  }

  private async find(organizationId: string, id: string) {
    if (!isValidObjectId(id)) throw new BadRequestException('Invalid document id');
    const document = (await this.documents
      .findOne({ _id: id, organizationId })
      .lean()
      .exec()) as StoredDocument | null;
    if (!document) throw new NotFoundException('Knowledge document not found');
    return document;
  }

  private vector(value: unknown): Float32Array | null {
    const bytes = Buffer.isBuffer(value)
      ? value
      : value && typeof value === 'object' && 'buffer' in value
        ? Buffer.from((value as { buffer: Uint8Array }).buffer)
        : null;
    if (!bytes || bytes.length % 4 !== 0) return null;
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    return new Float32Array(copy.buffer);
  }

  private dot(a: Float32Array, b: Float32Array) {
    let sum = 0;
    for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
    return sum;
  }

  private norm(a: Float32Array) {
    return Math.sqrt(this.dot(a, a));
  }

  private titleFrom(name: string) {
    return name.replace(/\.[A-Za-z0-9]+$/, '').replace(/[_-]+/g, ' ').trim() || 'Untitled document';
  }

  private toResponse(document: StoredDocument) {
    return {
      id: String(document._id),
      title: document.title,
      originalName: document.originalName,
      mimeType: document.mimeType ?? null,
      sizeBytes: document.sizeBytes,
      status: document.status,
      chunkCount: document.chunkCount ?? 0,
      truncated: document.truncated ?? false,
      failureMessage: document.failureMessage ?? null,
      uploadedByUserId: document.uploadedByUserId,
      createdAt: document.createdAt ?? null,
      updatedAt: document.updatedAt ?? null,
    };
  }

  private message(error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }

  /** The AI service's own reason ("The PDF is password-protected.") when it gave one. */
  private friendlyFailure(error: unknown) {
    const message = this.message(error);
    const detail = /"detail"\s*:\s*"([^"]{1,500})"/.exec(message)?.[1];
    if (detail) return detail;
    if (/automation is disabled|not configured|ServiceUnavailable/i.test(message)) {
      return 'The AI service is not available right now. Please try again later.';
    }
    return message.slice(0, 2_000);
  }
}
