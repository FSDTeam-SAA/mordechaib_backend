import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type KnowledgeChunkDocument = HydratedDocument<KnowledgeChunk>;

/**
 * One passage of a knowledge-base document and its embedding. The vector is
 * stored as little-endian float32 bytes (256 dims = 1 KB) so a whole
 * organization's knowledge base can be ranked in memory on each search.
 */
@Schema({ timestamps: true, collection: 'knowledge_chunks' })
export class KnowledgeChunk {
  @Prop({ required: true })
  organizationId!: string;

  @Prop({ required: true })
  documentId!: string;

  @Prop({ required: true, min: 0 })
  index!: number;

  @Prop({ required: true, maxlength: 4_000 })
  text!: string;

  @Prop({ type: Buffer, required: true })
  embedding!: Buffer;

  @Prop({ required: true, trim: true, maxlength: 100 })
  embeddingModel!: string;
}

export const KnowledgeChunkSchema = SchemaFactory.createForClass(KnowledgeChunk);
KnowledgeChunkSchema.index({ organizationId: 1, documentId: 1, index: 1 }, { unique: true });
KnowledgeChunkSchema.index({ organizationId: 1, embeddingModel: 1 });
