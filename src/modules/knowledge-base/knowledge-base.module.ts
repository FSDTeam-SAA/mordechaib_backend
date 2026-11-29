import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import {
  KnowledgeChunk,
  KnowledgeChunkSchema,
} from '../../database/schemas/knowledge-chunk.schema';
import {
  KnowledgeDocument,
  KnowledgeDocumentSchema,
} from '../../database/schemas/knowledge-document.schema';
import { AiIntegrationModule } from '../ai-integration/ai-integration.module';
import {
  AiKnowledgeController,
  KnowledgeBaseController,
} from './knowledge-base.controller';
import { KnowledgeBaseService } from './knowledge-base.service';

@Module({
  imports: [
    AiIntegrationModule,
    MongooseModule.forFeature([
      { name: KnowledgeDocument.name, schema: KnowledgeDocumentSchema },
      { name: KnowledgeChunk.name, schema: KnowledgeChunkSchema },
    ]),
  ],
  controllers: [KnowledgeBaseController, AiKnowledgeController],
  providers: [KnowledgeBaseService],
  exports: [KnowledgeBaseService],
})
export class KnowledgeBaseModule {}
