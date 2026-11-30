import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type KnowledgeDocumentDocument = HydratedDocument<KnowledgeDocument>;

export enum KnowledgeDocumentStatus {
  PROCESSING = 'PROCESSING',
  READY = 'READY',
  FAILED = 'FAILED',
}

/** A document an organization added to Laura's knowledge base. */
@Schema({ timestamps: true, collection: 'knowledge_documents' })
export class KnowledgeDocument {
  @Prop({ required: true, index: true })
  organizationId!: string;

  @Prop({ required: true, trim: true, maxlength: 200 })
  title!: string;

  @Prop({ required: true, trim: true, maxlength: 300 })
  originalName!: string;

  @Prop({ trim: true, maxlength: 200 })
  mimeType?: string;

  @Prop({ required: true, min: 0 })
  sizeBytes!: number;

  @Prop({ required: true })
  checksumSha256!: string;

  @Prop({
    enum: Object.values(KnowledgeDocumentStatus),
    default: KnowledgeDocumentStatus.PROCESSING,
    index: true,
  })
  status!: KnowledgeDocumentStatus;

  @Prop({ default: 0 })
  chunkCount!: number;

  @Prop({ default: 0 })
  textChars!: number;

  /** True when only the first part of a very long document was indexed. */
  @Prop({ default: false })
  truncated!: boolean;

  @Prop({ trim: true, maxlength: 100 })
  embeddingModel?: string;

  @Prop()
  dimensions?: number;

  @Prop({ maxlength: 2_000 })
  failureMessage?: string;

  @Prop({ required: true })
  uploadedByUserId!: string;
}

export const KnowledgeDocumentSchema =
  SchemaFactory.createForClass(KnowledgeDocument);
KnowledgeDocumentSchema.index({ organizationId: 1, createdAt: -1 });
KnowledgeDocumentSchema.index({ organizationId: 1, checksumSha256: 1 });
