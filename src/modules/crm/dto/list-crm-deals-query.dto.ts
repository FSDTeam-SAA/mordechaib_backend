import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { CrmDealStageCategory } from '../../../database/schemas/crm-deal.schema';

/** Synced pipeline deals (HubSpot / Salesforce), as stored by the CRM sync. */
export class ListCrmDealsQueryDto {
  @ApiPropertyOptional({ enum: CrmDealStageCategory, description: 'Default: all' })
  @IsOptional()
  @IsEnum(CrmDealStageCategory)
  stageCategory?: CrmDealStageCategory;

  @ApiPropertyOptional({ enum: ['HUBSPOT', 'SALESFORCE'] })
  @IsOptional()
  @IsIn(['HUBSPOT', 'SALESFORCE'])
  provider?: 'HUBSPOT' | 'SALESFORCE';

  @ApiPropertyOptional({
    description: 'Only deals the CRM has not updated for at least this many days',
    minimum: 1,
    maximum: 365,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(365)
  notUpdatedForDays?: number;

  @ApiPropertyOptional({ description: 'Only open deals whose close date has passed' })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  pastCloseOnly?: boolean;

  @ApiPropertyOptional({ maxLength: 200 })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  @ApiPropertyOptional({ default: 1, minimum: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  @ApiPropertyOptional({ default: 25, minimum: 1, maximum: 100 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 25;
}
