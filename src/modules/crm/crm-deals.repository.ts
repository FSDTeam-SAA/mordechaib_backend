import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { FilterQuery, Model } from 'mongoose';
import {
  CrmProviderType,
  NormalizedCrmDeal,
} from '../../common/types/crm-provider.interface';
import {
  CrmDeal,
  CrmDealStageCategory,
} from '../../database/schemas/crm-deal.schema';
import { ListCrmDealsQueryDto } from './dto/list-crm-deals-query.dto';

@Injectable()
export class CrmDealsRepository {
  constructor(
    @InjectModel(CrmDeal.name) private readonly deals: Model<CrmDeal>,
  ) {}

  async upsert(
    organizationId: string,
    provider: CrmProviderType,
    deal: NormalizedCrmDeal,
    syncedAt: Date,
    updatedLocallyAt?: Date,
  ) {
    return this.deals
      .findOneAndUpdate(
        { organizationId, provider, externalId: deal.externalId },
        {
          $set: {
            organizationId,
            provider,
            externalId: deal.externalId,
            name: deal.name,
            amount: deal.amount,
            currency: deal.currency,
            providerStage: deal.providerStage,
            stageCategory: deal.stageCategory as CrmDealStageCategory,
            closeDate: deal.closeDate,
            ownerId: deal.ownerId,
            ownerName: deal.ownerName,
            archived: deal.archived,
            providerUpdatedAt: deal.providerUpdatedAt,
            syncedAt,
            rawPayload: deal.rawPayload,
            ...(updatedLocallyAt ? { updatedLocallyAt } : {}),
          },
        },
        { upsert: true, new: true, runValidators: true },
      )
      .lean()
      .exec();
  }

  async upsertMany(
    organizationId: string,
    provider: CrmProviderType,
    items: NormalizedCrmDeal[],
    syncedAt: Date,
  ) {
    if (!items.length) return 0;
    const result = await this.deals.bulkWrite(
      items.map((deal) => ({
        updateOne: {
          filter: { organizationId, provider, externalId: deal.externalId },
          update: {
            $set: {
              organizationId,
              provider,
              externalId: deal.externalId,
              name: deal.name,
              amount: deal.amount,
              currency: deal.currency,
              providerStage: deal.providerStage,
              stageCategory: deal.stageCategory as CrmDealStageCategory,
              closeDate: deal.closeDate,
              ownerId: deal.ownerId,
              ownerName: deal.ownerName,
              archived: deal.archived,
              providerUpdatedAt: deal.providerUpdatedAt,
              syncedAt,
              rawPayload: deal.rawPayload,
            },
          },
          upsert: true,
        },
      })),
      { ordered: false },
    );
    return result.upsertedCount + result.modifiedCount + result.matchedCount;
  }

  aggregateRevenue(input: {
    organizationId: string;
    provider?: CrmProviderType;
    from?: Date;
    to?: Date;
    groupBy: 'stage' | 'month';
  }) {
    const match = {
      organizationId: input.organizationId,
      archived: false,
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.from || input.to
        ? {
            closeDate: {
              ...(input.from ? { $gte: input.from } : {}),
              ...(input.to ? { $lte: input.to } : {}),
            },
          }
        : {}),
    };
    const groupId =
      input.groupBy === 'stage'
        ? { currency: '$currency', stage: '$stageCategory' }
        : {
            currency: '$currency',
            month: {
              $dateToString: { format: '%Y-%m', date: '$closeDate' },
            },
          };
    return this.deals
      .aggregate<{
        _id: { currency: string; stage?: string; month?: string };
        totalAmount: number;
        dealCount: number;
      }>([
        { $match: match },
        {
          $group: {
            _id: groupId,
            totalAmount: { $sum: '$amount' },
            dealCount: { $sum: 1 },
          },
        },
        { $sort: { '_id.currency': 1, '_id.month': 1, '_id.stage': 1 } },
      ])
      .exec();
  }

  async list(
    organizationId: string,
    query: ListCrmDealsQueryDto,
    now = new Date(),
  ) {
    const filter: FilterQuery<CrmDeal> = { organizationId, archived: { $ne: true } };
    if (query.provider) filter.provider = query.provider;
    if (query.stageCategory) filter.stageCategory = query.stageCategory;
    const and: FilterQuery<CrmDeal>[] = [];
    if (query.pastCloseOnly) {
      filter.stageCategory = CrmDealStageCategory.OPEN;
      filter.closeDate = { $lt: now };
    }
    if (query.notUpdatedForDays) {
      const before = new Date(now.getTime() - query.notUpdatedForDays * 86_400_000);
      and.push({
        $or: [
          { providerUpdatedAt: { $lt: before } },
          { providerUpdatedAt: { $exists: false }, updatedAt: { $lt: before } },
        ],
      });
    }
    if (query.search?.trim()) {
      const search = query.search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      and.push({ name: { $regex: search, $options: 'i' } });
    }
    if (and.length) filter.$and = and;
    const [items, total] = await Promise.all([
      this.deals
        .find(filter)
        .select(
          'provider externalId name amount currency providerStage stageCategory closeDate ownerName providerUpdatedAt updatedAt',
        )
        .sort({ amount: -1, _id: 1 })
        .skip((query.page - 1) * query.limit)
        .limit(query.limit)
        .lean()
        .exec(),
      this.deals.countDocuments(filter).exec(),
    ]);
    return {
      items: items as Array<CrmDeal & { _id: unknown; updatedAt?: Date }>,
      total,
    };
  }

  findForBriefing(input: {
    organizationId: string;
    provider: CrmProviderType;
    from: Date;
    to: Date;
    limit: number;
  }) {
    return this.deals
      .find({
        organizationId: input.organizationId,
        provider: input.provider,
        archived: false,
        $or: [
          { stageCategory: CrmDealStageCategory.OPEN },
          { closeDate: { $gte: input.from, $lt: input.to } },
          { providerUpdatedAt: { $gte: input.from, $lt: input.to } },
          { updatedLocallyAt: { $gte: input.from, $lt: input.to } },
        ],
      })
      .select(
        'provider externalId name amount currency providerStage stageCategory closeDate ownerId ownerName providerUpdatedAt syncedAt updatedLocallyAt createdAt updatedAt',
      )
      .sort({ stageCategory: 1, closeDate: 1, providerUpdatedAt: -1, _id: -1 })
      .limit(input.limit)
      .lean()
      .exec();
  }
}
