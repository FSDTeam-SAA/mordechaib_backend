import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentOrg } from '../../common/decorators/current-org.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { UserRole } from '../../common/enums/user-role.enum';
import { OrganizationGuard } from '../../common/guards/organization.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { CrmDealsRepository } from './crm-deals.repository';
import { ListCrmDealsQueryDto } from './dto/list-crm-deals-query.dto';

const DAY = 86_400_000;

/**
 * Read-only list of the pipeline deals the CRM sync stored (crm_deals). This is
 * the same data the attention monitor uses, so "which deals are at risk?" gets
 * the same answer in chat, from the Sales agent and in the attention panel.
 */
@ApiTags('CRM')
@ApiBearerAuth()
@Controller('crm/deals')
@UseGuards(OrganizationGuard, RolesGuard)
@Roles(UserRole.OWNER, UserRole.ADMIN)
export class CrmDealsController {
  constructor(private readonly deals: CrmDealsRepository) {}

  @Get()
  @ApiOperation({
    summary:
      'List synced pipeline deals, with filters for stale deals (no CRM update for N days) and open deals past their close date',
  })
  async list(
    @CurrentOrg() org: { id: string },
    @Query() query: ListCrmDealsQueryDto,
  ) {
    const now = new Date();
    const result = await this.deals.list(org.id, query, now);
    return {
      items: result.items.map((deal) => {
        const lastUpdate = deal.providerUpdatedAt ?? deal.updatedAt ?? null;
        return {
          id: String(deal._id),
          provider: deal.provider,
          externalId: deal.externalId,
          name: deal.name,
          amount: deal.amount,
          currency: deal.currency,
          stage: deal.providerStage,
          stageCategory: deal.stageCategory,
          closeDate: deal.closeDate ?? null,
          ownerName: deal.ownerName ?? null,
          lastCrmUpdateAt: lastUpdate,
          daysSinceCrmUpdate: lastUpdate
            ? Math.floor((now.getTime() - new Date(lastUpdate).getTime()) / DAY)
            : null,
          pastCloseDate: Boolean(
            deal.stageCategory === 'OPEN' && deal.closeDate && deal.closeDate < now,
          ),
        };
      }),
      pagination: {
        page: query.page,
        limit: query.limit,
        total: result.total,
        pages: Math.ceil(result.total / query.limit),
      },
    };
  }
}
