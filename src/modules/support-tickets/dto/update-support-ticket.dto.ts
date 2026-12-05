import { ApiPropertyOptional, PartialType, PickType } from '@nestjs/swagger';
import { IsEnum, IsOptional, IsString, MaxLength } from 'class-validator';
import { SupportTicketStatus } from '../../../common/enums/support-ticket.enum';
import { CreateSupportTicketDto } from './create-support-ticket.dto';

export class UpdateSupportTicketDto extends PartialType(
  PickType(CreateSupportTicketDto, [
    'subject',
    'description',
    'category',
    'priority',
    'customerId',
    'assignedToUserId',
  ] as const),
) {
  @ApiPropertyOptional({ enum: SupportTicketStatus })
  @IsOptional()
  @IsEnum(SupportTicketStatus)
  status?: SupportTicketStatus;

  @ApiPropertyOptional({ example: 'Refund issued on 2026-11-30.' })
  @IsOptional()
  @IsString()
  @MaxLength(5_000)
  resolutionNote?: string;
}
