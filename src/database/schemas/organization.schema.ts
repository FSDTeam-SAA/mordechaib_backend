import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';
import { BusinessIndustry } from '../../common/enums/business-industry.enum';
import { BusinessSize } from '../../common/enums/business-size.enum';
import { OnboardingStep } from '../../common/enums/onboarding-step.enum';
import { OrganizationStatus } from '../../common/enums/organization-status.enum';
import { SetupType } from '../../common/enums/setup-type.enum';

export type OrganizationDocument = HydratedDocument<Organization>;

@Schema({ timestamps: true, collection: 'organizations' })
export class Organization {
  // Added by Mongoose's timestamps schema option.
  createdAt?: Date;
  updatedAt?: Date;

  @Prop({ required: true, trim: true })
  name!: string;

  @Prop({ default: 'UTC' })
  timezone!: string;

  @Prop({
    default: OrganizationStatus.ACTIVE,
    enum: Object.values(OrganizationStatus),
    index: true,
  })
  status!: OrganizationStatus;

  @Prop({ default: false, index: true })
  isInternal!: boolean;

  @Prop()
  suspendedAt?: Date;

  @Prop()
  suspendedBy?: string;

  @Prop({ trim: true })
  suspendedReason?: string;

  @Prop({ default: 'STARTER' })
  plan!: string;

  @Prop({ trim: true })
  website?: string;

  @Prop({ trim: true })
  phoneNumber?: string;

  @Prop({ lowercase: true, trim: true })
  emailAddress?: string;

  @Prop({ trim: true, default: 'en' })
  language!: string;

  @Prop({ trim: true })
  logoUrl?: string;

  @Prop({ trim: true })
  faviconUrl?: string;

  @Prop({ default: false })
  maintenanceMode!: boolean;

  @Prop({ trim: true, uppercase: true, default: 'USD' })
  defaultCurrency!: string;

  @Prop({ default: 'MM/DD/YYYY' })
  dateFormat!: string;

  @Prop({ default: '12H' })
  timeFormat!: string;

  @Prop({ type: { start: String, end: String }, _id: false })
  businessHours?: {
    start: string;
    end: string;
  };

  @Prop({
    type: {
      city: String,
      street: String,
      state: String,
      postalCode: String,
    },
    _id: false,
  })
  address?: {
    city: string;
    street: string;
    state: string;
    postalCode: string;
  };

  @Prop({ enum: Object.values(BusinessIndustry) })
  industry?: BusinessIndustry;

  @Prop({ enum: Object.values(BusinessSize) })
  businessSize?: BusinessSize;

  @Prop({
    default: OnboardingStep.COMPANY_DETAILS,
    enum: Object.values(OnboardingStep),
    index: true,
  })
  onboardingStep!: OnboardingStep;

  @Prop()
  onboardingCompletedAt?: Date;

  @Prop({ enum: Object.values(SetupType), index: true })
  setupType?: SetupType;

  @Prop({ index: true })
  setupPackageId?: string;

  @Prop()
  setupPathSelectedAt?: Date;

  @Prop()
  updatedBy?: string;
}

export const OrganizationSchema = SchemaFactory.createForClass(Organization);
OrganizationSchema.index({ isInternal: 1, status: 1, createdAt: -1 });
OrganizationSchema.index({ isInternal: 1, suspendedAt: -1 });
OrganizationSchema.index({ setupType: 1, setupPathSelectedAt: -1 });
