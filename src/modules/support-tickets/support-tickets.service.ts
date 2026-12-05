import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import crypto from 'crypto';
import { isValidObjectId } from 'mongoose';
import {
  OPEN_SUPPORT_TICKET_STATUSES,
  SupportTicketChannel,
  SupportTicketPriority,
  SupportTicketStatus,
} from '../../common/enums/support-ticket.enum';
import {
  AiProposalAgent,
  AiProposalSource,
  AiProposalSourceType,
} from '../../database/schemas/ai-action-proposal.schema';
import { SupportTicket } from '../../database/schemas/support-ticket.schema';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { ContactsService } from '../contacts/contacts.service';
import { UsersService } from '../users/users.service';
import { CreateSupportTicketDto } from './dto/create-support-ticket.dto';
import { ListSupportTicketsQueryDto } from './dto/list-support-tickets-query.dto';
import { UpdateSupportTicketDto } from './dto/update-support-ticket.dto';
import { SupportTicketsRepository } from './support-tickets.repository';

type StoredTicket = SupportTicket & {
  _id: unknown;
  createdAt?: Date;
  updatedAt?: Date;
};

const CLOSED_STATUSES = [
  SupportTicketStatus.RESOLVED,
  SupportTicketStatus.CLOSED,
];

@Injectable()
export class SupportTicketsService {
  constructor(
    private readonly repository: SupportTicketsRepository,
    private readonly contacts: ContactsService,
    private readonly users: UsersService,
    private readonly audits: AuditLogsService,
  ) {}

  async create(
    organizationId: string,
    userId: string,
    dto: CreateSupportTicketDto,
  ) {
    await this.assertReferences(organizationId, dto);
    const ticket = await this.createWithNumber({
      ...this.fields(dto),
      organizationId,
      createdByUserId: userId,
    });
    await this.audit(organizationId, userId, 'SUPPORT_TICKET_CREATED', ticket);
    return this.toResponse(ticket);
  }

  /**
   * Executes an approved CREATE_SUPPORT_TICKET proposal. Idempotent per
   * proposal: a retried execution returns the ticket it already created.
   */
  async createFromAiProposal(
    organizationId: string,
    userId: string,
    dto: CreateSupportTicketDto,
    trace: {
      aiActionProposalId: string;
      proposedByAgent: AiProposalAgent;
      source?: AiProposalSource;
    },
  ) {
    const existing = await this.repository.findByAiActionProposalId(
      organizationId,
      trace.aiActionProposalId,
    );
    if (existing) return this.toResponse(existing as StoredTicket);
    await this.assertReferences(organizationId, dto);
    try {
      const ticket = await this.createWithNumber({
        ...this.fields(dto),
        channel: dto.channel ?? this.channelFor(trace.source),
        organizationId,
        createdByUserId: userId,
        aiActionProposalId: trace.aiActionProposalId,
        proposedByAgent: trace.proposedByAgent,
        ...(trace.source ? { source: trace.source } : {}),
      });
      await this.audit(
        organizationId,
        userId,
        'SUPPORT_TICKET_CREATED',
        ticket,
        { aiActionProposalId: trace.aiActionProposalId },
      );
      return this.toResponse(ticket);
    } catch (error) {
      if (!this.isDuplicateKey(error)) throw error;
      const raced = await this.repository.findByAiActionProposalId(
        organizationId,
        trace.aiActionProposalId,
      );
      if (!raced) throw error;
      return this.toResponse(raced as StoredTicket);
    }
  }

  async list(organizationId: string, query: ListSupportTicketsQueryDto) {
    const result = await this.repository.list(
      organizationId,
      query.page,
      query.limit,
      {
        status: query.status,
        openOnly: query.openOnly,
        priority: query.priority,
        contactId: query.customerId,
        search: query.search?.trim(),
      },
    );
    return {
      items: result.items.map((item) => this.toResponse(item as StoredTicket)),
      pagination: {
        page: query.page,
        limit: query.limit,
        total: result.total,
        pages: Math.ceil(result.total / query.limit),
      },
    };
  }

  async get(organizationId: string, id: string) {
    const ticket = await this.repository.findById(organizationId, id);
    if (!ticket) throw new NotFoundException('Support ticket not found');
    return this.toResponse(ticket as StoredTicket);
  }

  async update(
    organizationId: string,
    userId: string,
    id: string,
    dto: UpdateSupportTicketDto,
  ) {
    if (Object.values(dto).every((value) => value === undefined)) {
      throw new BadRequestException('No support ticket changes were provided');
    }
    const current = await this.repository.findById(organizationId, id);
    if (!current) throw new NotFoundException('Support ticket not found');
    await this.assertReferences(organizationId, dto);
    const { customerId, status, ...rest } = dto;
    const update: Partial<SupportTicket> = { ...rest };
    if (customerId !== undefined) update.contactId = customerId;
    if (status && status !== current.status) {
      update.status = status;
      update.statusChangedAt = new Date();
      if (CLOSED_STATUSES.includes(status)) update.resolvedAt = new Date();
      else (update as { resolvedAt: Date | null }).resolvedAt = null;
    }
    const ticket = await this.repository.update(organizationId, id, update);
    if (!ticket) throw new NotFoundException('Support ticket not found');
    await this.audit(
      organizationId,
      userId,
      'SUPPORT_TICKET_UPDATED',
      ticket as StoredTicket,
    );
    return this.toResponse(ticket as StoredTicket);
  }

  /** Open tickets created before `createdBefore`, oldest first (proactive monitor). */
  async listStaleOpen(organizationId: string, createdBefore: Date, limit = 50) {
    const items = await this.repository.findOpenOlderThan(
      organizationId,
      createdBefore,
      limit,
    );
    return items.map((item) => this.toResponse(item as StoredTicket));
  }

  isOpen(status: SupportTicketStatus) {
    return OPEN_SUPPORT_TICKET_STATUSES.includes(status);
  }

  private fields(dto: CreateSupportTicketDto): Partial<SupportTicket> {
    return {
      subject: dto.subject.trim(),
      description: dto.description.trim(),
      ...(dto.category?.trim() ? { category: dto.category.trim() } : {}),
      priority: dto.priority ?? SupportTicketPriority.MEDIUM,
      channel: dto.channel ?? SupportTicketChannel.MANUAL,
      ...(dto.customerId ? { contactId: dto.customerId } : {}),
      ...(dto.assignedToUserId
        ? { assignedToUserId: dto.assignedToUserId }
        : {}),
      status: SupportTicketStatus.OPEN,
    };
  }

  private async createWithNumber(
    input: Partial<SupportTicket>,
  ): Promise<StoredTicket> {
    // Ticket numbers are random; one retry turns the (very unlikely)
    // collision into a non-event instead of a 500.
    for (let attempt = 0; ; attempt += 1) {
      try {
        const created = await this.repository.create({
          ...input,
          ticketNumber: this.ticketNumber(),
        });
        return created.toObject() as StoredTicket;
      } catch (error) {
        const keyPattern = (error as { keyPattern?: Record<string, unknown> })
          .keyPattern;
        const collision =
          this.isDuplicateKey(error) && !!keyPattern?.ticketNumber;
        if (!collision || attempt > 0) throw error;
      }
    }
  }

  private async assertReferences(
    organizationId: string,
    dto: { customerId?: string; assignedToUserId?: string },
  ) {
    if (dto.customerId) {
      await this.contacts.assertActiveIds(organizationId, [dto.customerId]);
    }
    if (dto.assignedToUserId) {
      if (!isValidObjectId(dto.assignedToUserId)) {
        throw new BadRequestException('assignedToUserId is invalid');
      }
      const user = await this.users.findById(dto.assignedToUserId);
      if (!user || user.organizationId !== organizationId) {
        throw new BadRequestException(
          'assignedToUserId must belong to this organization',
        );
      }
    }
  }

  private channelFor(source?: AiProposalSource) {
    switch (source?.type) {
      case AiProposalSourceType.CALL_AUDIO:
      case AiProposalSourceType.CALL_TRANSCRIPT:
        return SupportTicketChannel.PHONE;
      case AiProposalSourceType.ZOOM_MEETING:
      case AiProposalSourceType.GOOGLE_MEET:
        return SupportTicketChannel.MEETING;
      case AiProposalSourceType.USER_MESSAGE:
        return SupportTicketChannel.CHAT;
      default:
        return SupportTicketChannel.MANUAL;
    }
  }

  private ticketNumber() {
    const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    return `TCK-${date}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  }

  private isDuplicateKey(error: unknown) {
    return (error as { code?: number })?.code === 11000;
  }

  private async audit(
    organizationId: string,
    userId: string,
    action: string,
    ticket: StoredTicket,
    metadata: Record<string, unknown> = {},
  ) {
    await this.audits
      .create({
        organizationId,
        userId,
        action,
        resourceType: 'SupportTicket',
        resourceId: String(ticket._id),
        metadata: { ticketNumber: ticket.ticketNumber, ...metadata },
      })
      .catch(() => undefined);
  }

  toResponse(ticket: StoredTicket) {
    return {
      id: String(ticket._id),
      ticketNumber: ticket.ticketNumber,
      subject: ticket.subject,
      description: ticket.description,
      category: ticket.category ?? null,
      priority: ticket.priority,
      status: ticket.status,
      channel: ticket.channel,
      customerId: ticket.contactId ?? null,
      assignedToUserId: ticket.assignedToUserId ?? null,
      resolutionNote: ticket.resolutionNote ?? null,
      resolvedAt: ticket.resolvedAt ?? null,
      source: ticket.source ?? null,
      aiActionProposalId: ticket.aiActionProposalId ?? null,
      proposedByAgent: ticket.proposedByAgent ?? null,
      createdByUserId: ticket.createdByUserId,
      createdAt: ticket.createdAt ?? null,
      updatedAt: ticket.updatedAt ?? null,
    };
  }
}
