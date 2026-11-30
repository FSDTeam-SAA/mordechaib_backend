import { ConfigService } from '@nestjs/config';
import { Model } from 'mongoose';
import { KnowledgeChunk } from '../../database/schemas/knowledge-chunk.schema';
import { KnowledgeDocument } from '../../database/schemas/knowledge-document.schema';
import { User } from '../../database/schemas/user.schema';
import { AiServiceClient } from '../ai-integration/ai-service.client';
import { KnowledgeBaseService } from './knowledge-base.service';

const vector = (values: number[]) => Buffer.from(Float32Array.from(values).buffer);

type Chunk = { _id: string; documentId: string; index: number; text: string; embedding: Buffer };

describe('KnowledgeBaseService search', () => {
  const organizationId = '66cc9bdfa847ea856c7b41d2';
  const docA = '66cc9bdfa847ea856c7b41e1';
  const docB = '66cc9bdfa847ea856c7b41e2';
  const deleted = '66cc9bdfa847ea856c7b41e3';

  function service(chunks: Chunk[], readyDocuments = [
    { _id: docA, title: 'Price list 2026' },
    { _id: docB, title: 'Refund policy' },
  ]) {
    const chunkModel = {
      find: jest.fn((filter: Record<string, any>) => {
        if (filter._id) {
          // Phase 2: load the text of the winning chunks.
          const ids: string[] = filter._id.$in;
          return {
            select: () => ({
              lean: () => ({ exec: async () => chunks.filter((c) => ids.includes(c._id)) }),
            }),
          };
        }
        // Phase 1: rank vectors of READY documents only.
        const allowed: string[] = filter.documentId.$in;
        return {
          select: () => ({
            limit: () => ({
              lean: () => ({
                cursor: () =>
                  (async function* () {
                    for (const c of chunks) {
                      if (allowed.includes(c.documentId)) yield { _id: c._id, embedding: c.embedding };
                    }
                  })(),
              }),
            }),
          }),
        };
      }),
    };
    const documentModel = {
      find: jest.fn(() => ({
        select: () => ({ lean: () => ({ exec: async () => readyDocuments }) }),
      })),
    };
    return {
      chunkModel,
      knowledge: new KnowledgeBaseService(
        documentModel as unknown as Model<KnowledgeDocument>,
        chunkModel as unknown as Model<KnowledgeChunk>,
        {} as Model<User>,
        {} as AiServiceClient,
        { get: (_k: string, d: unknown) => d } as unknown as ConfigService,
      ),
    };
  }

  const query = {
    requesterUserId: '66cc9bdfa847ea856c7b41b1',
    embedding: [1, 0.1, 0, 0, 0, 0, 0, 0],
    embeddingModel: 'text-embedding-3-small',
  };

  it('ranks passages by cosine similarity and names their documents', async () => {
    const { knowledge, chunkModel } = service([
      { _id: 'c1', documentId: docA, index: 0, text: 'Pro plan costs $49.', embedding: vector([1, 0, 0, 0, 0, 0, 0, 0]) },
      { _id: 'c2', documentId: docB, index: 3, text: 'Refunds within 30 days.', embedding: vector([0, 1, 0, 0, 0, 0, 0, 0]) },
      { _id: 'c3', documentId: docA, index: 1, text: 'Team plan costs $99.', embedding: vector([0.8, 0.2, 0, 0, 0, 0, 0, 0]) },
      { _id: 'c4', documentId: docA, index: 2, text: 'Wrong size vector.', embedding: vector([1, 0]) },
      { _id: 'c5', documentId: deleted, index: 0, text: 'Orphan of a deleted document.', embedding: vector([1, 0.1, 0, 0, 0, 0, 0, 0]) },
    ]);

    const result = await knowledge.search(organizationId, { ...query, limit: 2 });

    expect(chunkModel.find.mock.calls[0][0]).toMatchObject({
      organizationId,
      embeddingModel: 'text-embedding-3-small',
      documentId: { $in: [docA, docB] },
    });
    expect(result.items.map((item) => item.text)).toEqual([
      'Pro plan costs $49.',
      'Team plan costs $99.',
    ]);
    expect(result.items[0]).toMatchObject({ documentTitle: 'Price list 2026', index: 0 });
    expect(result.items[0].score).toBeGreaterThan(result.items[1].score);
  });

  it('returns nothing for a zero query vector or an empty knowledge base', async () => {
    const { knowledge } = service([]);
    expect(
      (await knowledge.search(organizationId, { ...query, embedding: [0, 0, 0, 0, 0, 0, 0, 0] })).items,
    ).toEqual([]);
    const empty = service([], []);
    expect((await empty.knowledge.search(organizationId, query)).items).toEqual([]);
  });
});
