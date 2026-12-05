import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentOrg } from '../../common/decorators/current-org.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { UserRole } from '../../common/enums/user-role.enum';
import { OrganizationGuard } from '../../common/guards/organization.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { RequestUser } from '../../common/types/request-context.type';
import { CreateSupportTicketDto } from './dto/create-support-ticket.dto';
import { ListSupportTicketsQueryDto } from './dto/list-support-tickets-query.dto';
import { UpdateSupportTicketDto } from './dto/update-support-ticket.dto';
import { SupportTicketsService } from './support-tickets.service';

/**
 * Support tickets for the organization's own customers. (Tickets to Noltra's
 * platform support team are `support/requests`.)
 */
@ApiTags('Customer Support Tickets')
@ApiBearerAuth()
@Controller('customer-support/tickets')
@UseGuards(OrganizationGuard)
export class SupportTicketsController {
  constructor(private readonly tickets: SupportTicketsService) {}

  @Post()
  @UseGuards(RolesGuard)
  @Roles(UserRole.OWNER, UserRole.ADMIN, UserRole.MEMBER)
  @ApiOperation({ summary: 'Create a customer support ticket' })
  create(
    @CurrentOrg() org: { id: string },
    @CurrentUser() user: RequestUser,
    @Body() dto: CreateSupportTicketDto,
  ) {
    return this.tickets.create(org.id, user.id, dto);
  }

  @Get()
  @ApiOperation({ summary: 'List customer support tickets' })
  list(
    @CurrentOrg() org: { id: string },
    @Query() query: ListSupportTicketsQueryDto,
  ) {
    return this.tickets.list(org.id, query);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a customer support ticket' })
  get(@CurrentOrg() org: { id: string }, @Param('id') id: string) {
    return this.tickets.get(org.id, id);
  }

  @Patch(':id')
  @UseGuards(RolesGuard)
  @Roles(UserRole.OWNER, UserRole.ADMIN, UserRole.MEMBER)
  @ApiOperation({
    summary: 'Update a customer support ticket (status, priority, assignee...)',
  })
  update(
    @CurrentOrg() org: { id: string },
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body() dto: UpdateSupportTicketDto,
  ) {
    return this.tickets.update(org.id, user.id, id, dto);
  }
}
