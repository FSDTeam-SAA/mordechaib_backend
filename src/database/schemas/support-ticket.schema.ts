import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';
import {
  SupportTicketChannel,
  SupportTicketPriority,
  SupportTicketStatus,
} from '../../common/enums/support-ticket.enum';
import {
  AiActionProposal,
  AiProposalAgent,
  AiProposalAgentSchema,
  AiProposalSource,
  AiProposalSourceSchema,
} from './ai-action-proposal.schema';

export type SupportTicketDocument = HydratedDocument<SupportTicket>;

/**
 * A support ticket raised for one of the organization's own customers
 * (not Noltra's platform help desk, which lives in `support_requests`).
 */
@Schema({ timestamps: true, collection: 'customer_support_tickets' })
export class SupportTicket {
  @Prop({ required: true, index: true })
  organizationId!: string;

  @Prop({ required: true, trim: true, maxlength: 40 })
  ticketNumber!: string;

  @Prop({ required: true, trim: true, maxlength: 200 })
  subject!: string;

  @Prop({ required: true, maxlength: 10_000 })
  description!: string;

  @Prop({ trim: true, maxlength: 100 })
  category?: string;

  @Prop({
    enum: Object.values(SupportTicketPriority),
    default: SupportTicketPriority.MEDIUM,
  })
  priority!: SupportTicketPriority;

  @Prop({
    enum: Object.values(SupportTicketStatus),
    default: SupportTicketStatus.OPEN,
    index: true,
  })
  status!: SupportTicketStatus;

  @Prop({
    enum: Object.values(SupportTicketChannel),
    default: SupportTicketChannel.MANUAL,
  })
  channel!: SupportTicketChannel;

  /** Noltra customer (customer_contacts) this ticket is about, if known. */
  @Prop({ trim: true, index: true })
  contactId?: string;

  @Prop({ trim: true })
  assignedToUserId?: string;

  @Prop({ maxlength: 5_000 })
  resolutionNote?: string;

  @Prop()
  resolvedAt?: Date;

  @Prop()
  statusChangedAt?: Date;

  @Prop({ required: true })
  createdByUserId!: string;

  @Prop({ type: AiProposalSourceSchema })
  source?: AiProposalSource;

  @Prop({ ref: AiActionProposal.name })
  aiActionProposalId?: string;

  @Prop({ type: AiProposalAgentSchema })
  proposedByAgent?: AiProposalAgent;
}

export const SupportTicketSchema = SchemaFactory.createForClass(SupportTicket);
SupportTicketSchema.index(
  { organizationId: 1, ticketNumber: 1 },
  { unique: true },
);
SupportTicketSchema.index({ organizationId: 1, status: 1, priority: 1 });
SupportTicketSchema.index({ organizationId: 1, contactId: 1, createdAt: -1 });
SupportTicketSchema.index(
  { organizationId: 1, aiActionProposalId: 1 },
  {
    unique: true,
    partialFilterExpression: { aiActionProposalId: { $type: 'string' } },
  },
);
