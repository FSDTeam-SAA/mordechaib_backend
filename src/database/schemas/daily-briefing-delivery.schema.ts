import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type DailyBriefingDeliveryDocument =
  HydratedDocument<DailyBriefingDelivery>;

export enum DailyBriefingDeliveryStatus {
  REQUESTED = 'REQUESTED',
  DELIVERED = 'DELIVERED',
  FAILED = 'FAILED',
}

/**
 * One row per user per local day: the scheduler's claim that today's
 * briefing was requested, and whether it reached the user. The unique index
 * keeps several app instances (or cron overlaps) from sending it twice.
 */
@Schema({ timestamps: true, collection: 'daily_briefing_deliveries' })
export class DailyBriefingDelivery {
  @Prop({ required: true, index: true })
  organizationId!: string;

  @Prop({ required: true })
  userId!: string;

  /** The user's local date, YYYY-MM-DD. */
  @Prop({ required: true })
  dateKey!: string;

  @Prop({ required: true, trim: true, maxlength: 100 })
  timezone!: string;

  @Prop({
    enum: Object.values(DailyBriefingDeliveryStatus),
    default: DailyBriefingDeliveryStatus.REQUESTED,
    index: true,
  })
  status!: DailyBriefingDeliveryStatus;

  @Prop()
  briefingId?: string;

  @Prop({ default: 0 })
  attempts!: number;

  @Prop({ maxlength: 2_000 })
  lastError?: string;

  @Prop()
  deliveredAt?: Date;

  /** True when the email went out without the AI briefing (it failed). */
  @Prop({ default: false })
  degraded!: boolean;
}

export const DailyBriefingDeliverySchema = SchemaFactory.createForClass(
  DailyBriefingDelivery,
);
DailyBriefingDeliverySchema.index({ userId: 1, dateKey: 1 }, { unique: true });
DailyBriefingDeliverySchema.index({ status: 1, createdAt: 1 });
