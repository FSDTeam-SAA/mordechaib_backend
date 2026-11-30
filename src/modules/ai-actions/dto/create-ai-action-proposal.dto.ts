import {
  ApiProperty,
  ApiPropertyOptional,
  OmitType,
  PickType,
} from '@nestjs/swagger';
import {
  IsEnum,
  IsMongoId,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { CustomerLeadStatus } from '../../../common/enums/customer-lead-status.enum';
import { CreateConnectedMeetingDto } from '../../meeting-bots/dto/create-connected-meeting.dto';
import { CreateSupportTicketDto } from '../../support-tickets/dto/create-support-ticket.dto';
import { CreateTaskDto } from '../../tasks/dto/create-task.dto';

/** Payload validation shared by internally persisted AI action drafts. */
export class AiTaskActionPayloadDto extends PickType(CreateTaskDto, [
  'title',
  'description',
  'assignedToUserId',
  'department',
  'priority',
  'dueDate',
  'estimatedDurationMinutes',
  'stakeholderIds',
  'dependencies',
  'requiredAttachments',
  'reminder',
  'subtasks',
  'tags',
] as const) {
  @ApiPropertyOptional({
    description:
      'Noltra customer ID resolved from the organization-scoped customer directory',
    example: '66cc9bdfa847ea856c7b41d2',
  })
  @IsOptional()
  @IsMongoId()
  customerId?: string;
}

export class AiMeetingActionPayloadDto extends PickType(
  CreateConnectedMeetingDto,
  [
    'platform',
    'title',
    'agenda',
    'startsAt',
    'durationMinutes',
    'timezone',
    'invitees',
    'reminderMinutesBeforeStart',
    'sendBot',
    'botName',
  ] as const,
) {
  @ApiPropertyOptional({
    description:
      'Noltra customer ID resolved from the organization-scoped customer directory',
    example: '66cc9bdfa847ea856c7b41d2',
  })
  @IsOptional()
  @IsMongoId()
  customerId?: string;
}

/**
 * UPDATE_CONTACT: changes to a contact in Noltra's own CRM. At least one of
 * `leadStatus` or `note` is required (checked in AiActionsService).
 */
export class AiContactUpdateActionPayloadDto {
  @ApiProperty({
    description: 'Noltra customer (contact) ID',
    example: '66cc9bdfa847ea856c7b41d2',
  })
  @IsMongoId()
  customerId!: string;

  @ApiPropertyOptional({ enum: CustomerLeadStatus })
  @IsOptional()
  @IsEnum(CustomerLeadStatus)
  leadStatus?: CustomerLeadStatus;

  @ApiPropertyOptional({
    description: 'Note to log on the contact (saved with source AI)',
    maxLength: 10_000,
  })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(10_000)
  note?: string;
}

/** CREATE_SUPPORT_TICKET: the ticket fields an AI proposal may set. */
export class AiSupportTicketActionPayloadDto extends OmitType(
  CreateSupportTicketDto,
  ['assignedToUserId'] as const,
) {}
