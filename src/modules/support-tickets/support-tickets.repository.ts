import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { FilterQuery, Model, isValidObjectId } from 'mongoose';
import {
  OPEN_SUPPORT_TICKET_STATUSES,
  SupportTicketPriority,
  SupportTicketStatus,
} from '../../common/enums/support-ticket.enum';
import { SupportTicket } from '../../database/schemas/support-ticket.schema';

export type SupportTicketFilters = {
  status?: SupportTicketStatus;
  openOnly?: boolean;
  priority?: SupportTicketPriority;
  contactId?: string;
  search?: string;
};

@Injectable()
export class SupportTicketsRepository {
  constructor(
    @InjectModel(SupportTicket.name)
    private readonly model: Model<SupportTicket>,
  ) {}

  create(input: Partial<SupportTicket>) {
    return this.model.create(input);
  }

  findById(organizationId: string, id: string) {
    if (!isValidObjectId(id)) return Promise.resolve(null);
    return this.model.findOne({ _id: id, organizationId }).lean().exec();
  }

  findByAiActionProposalId(organizationId: string, aiActionProposalId: string) {
    return this.model
      .findOne({ organizationId, aiActionProposalId })
      .lean()
      .exec();
  }

  update(organizationId: string, id: string, update: Partial<SupportTicket>) {
    return this.model
      .findOneAndUpdate({ _id: id, organizationId }, { $set: update }, {
        new: true,
      })
      .lean()
      .exec();
  }

  async list(
    organizationId: string,
    page: number,
    limit: number,
    filters: SupportTicketFilters,
  ) {
    const filter: FilterQuery<SupportTicket> = { organizationId };
    if (filters.status) filter.status = filters.status;
    else if (filters.openOnly) {
      filter.status = { $in: OPEN_SUPPORT_TICKET_STATUSES };
    }
    if (filters.priority) filter.priority = filters.priority;
    if (filters.contactId) filter.contactId = filters.contactId;
    if (filters.search) {
      const search = filters.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.$or = [
        { subject: { $regex: search, $options: 'i' } },
        { description: { $regex: search, $options: 'i' } },
        { ticketNumber: { $regex: search, $options: 'i' } },
      ];
    }
    const [items, total] = await Promise.all([
      this.model
        .find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean()
        .exec(),
      this.model.countDocuments(filter).exec(),
    ]);
    return { items, total };
  }

  /** Open tickets created before `createdBefore` (oldest first), for monitoring. */
  findOpenOlderThan(organizationId: string, createdBefore: Date, limit: number) {
    return this.model
      .find({
        organizationId,
        status: { $in: OPEN_SUPPORT_TICKET_STATUSES },
        createdAt: { $lt: createdBefore },
      })
      .sort({ createdAt: 1 })
      .limit(limit)
      .lean()
      .exec();
  }
}
