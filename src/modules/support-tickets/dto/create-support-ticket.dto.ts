import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEnum,
  IsMongoId,
  IsOptional,
  IsString,
  Length,
  MaxLength,
} from 'class-validator';
import {
  SupportTicketChannel,
  SupportTicketPriority,
} from '../../../common/enums/support-ticket.enum';

export class CreateSupportTicketDto {
  @ApiProperty({ example: 'Invoice shows the wrong amount' })
  @IsString()
  @Length(3, 200)
  subject!: string;

  @ApiProperty({
    example: 'The customer was charged twice for the October invoice.',
  })
  @IsString()
  @Length(1, 10_000)
  description!: string;

  @ApiPropertyOptional({ example: 'Billing' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  category?: string;

  @ApiPropertyOptional({
    enum: SupportTicketPriority,
    default: SupportTicketPriority.MEDIUM,
  })
  @IsOptional()
  @IsEnum(SupportTicketPriority)
  priority?: SupportTicketPriority;

  @ApiPropertyOptional({ enum: SupportTicketChannel })
  @IsOptional()
  @IsEnum(SupportTicketChannel)
  channel?: SupportTicketChannel;

  @ApiPropertyOptional({ description: 'Noltra customer (contact) ID' })
  @IsOptional()
  @IsMongoId()
  customerId?: string;

  @ApiPropertyOptional({ description: 'Organization user ID' })
  @IsOptional()
  @IsMongoId()
  assignedToUserId?: string;
}
