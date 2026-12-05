import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { CustomerContactStatus } from '../../../common/enums/customer-contact-status.enum';
import { CustomerLeadStatus } from '../../../common/enums/customer-lead-status.enum';

export class ListContactsQueryDto {
  @ApiPropertyOptional({ type: Number, default: 1, minimum: 1 })
  @Type(() => Number)
  @IsOptional()
  @IsInt()
  @Min(1)
  page: number = 1;

  @ApiPropertyOptional({ type: Number, default: 20, minimum: 1, maximum: 100 })
  @Type(() => Number)
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;

  @ApiPropertyOptional({ type: String, maxLength: 200 })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  @ApiPropertyOptional({
    type: String,
    enum: CustomerContactStatus,
    default: CustomerContactStatus.ACTIVE,
  })
  @IsOptional()
  @IsEnum(CustomerContactStatus)
  status: CustomerContactStatus = CustomerContactStatus.ACTIVE;

  @ApiPropertyOptional({ type: String, enum: CustomerLeadStatus })
  @IsOptional()
  @IsEnum(CustomerLeadStatus)
  leadStatus?: CustomerLeadStatus;
}
