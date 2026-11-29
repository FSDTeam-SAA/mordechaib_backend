import {
  BadRequestException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiProduces,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Response } from 'express';
import { isValidObjectId, Model } from 'mongoose';
import { CurrentOrg } from '../../common/decorators/current-org.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RawResponse } from '../../common/decorators/raw-response.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { ExecutiveBriefingStatus } from '../../common/enums/executive-briefing.enum';
import { UserRole } from '../../common/enums/user-role.enum';
import { localDateKey } from '../../common/helpers/local-date-range.helper';
import { OrganizationGuard } from '../../common/guards/organization.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { RequestUser } from '../../common/types/request-context.type';
import { Organization } from '../../database/schemas/organization.schema';
import { User } from '../../database/schemas/user.schema';
import { ExecutiveBriefingsService } from '../chief-of-staff/executive-briefings.service';
import { AttentionService } from './attention.service';
import { BriefingPdfService } from './briefing-pdf.service';
import { DailyBriefingService } from './daily-briefing.service';

@ApiTags('Chief of Staff')
@ApiBearerAuth()
@Controller('chief-of-staff')
@UseGuards(OrganizationGuard, RolesGuard)
@Roles(UserRole.OWNER, UserRole.ADMIN)
export class ProactiveController {
  constructor(
    private readonly attention: AttentionService,
    private readonly dailyBriefings: DailyBriefingService,
    private readonly briefings: ExecutiveBriefingsService,
    private readonly pdf: BriefingPdfService,
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Organization.name)
    private readonly organizations: Model<Organization>,
  ) {}

  @Get('attention')
  @ApiOperation({
    summary:
      'What needs the owner\'s attention now: overdue tasks, open follow-ups, stalled proposals/deals, waiting approvals, open tickets, upcoming meetings - ranked urgent / important / can wait',
  })
  @ApiQuery({ name: 'ai', required: false, description: 'false = rule-based wording only (no AI call)' })
  async getAttention(
    @CurrentOrg() org: { id: string },
    @CurrentUser() user: RequestUser,
    @Query('ai') ai?: string,
  ) {
    const profile = await this.users
      .findOne({ _id: user.id, organizationId: org.id }, { firstName: 1, timezone: 1 })
      .lean()
      .exec();
    return this.attention.report(
      org.id,
      { name: profile?.firstName, timezone: profile?.timezone },
      { useAi: ai !== 'false' },
    );
  }

  @Post('daily-briefing/send-now')
  @Throttle({ default: { ttl: 60_000, limit: 3 } })
  @ApiOperation({
    summary:
      "Prepare and send today's morning briefing to me now (email + PDF + notification); once per day",
  })
  sendNow(@CurrentOrg() org: { id: string }, @CurrentUser() user: RequestUser) {
    return this.dailyBriefings.requestNow(org.id, user.id);
  }

  @Get('briefings/id/:briefingId/pdf')
  @RawResponse()
  @ApiProduces('application/pdf')
  @ApiOperation({ summary: 'Download a READY executive briefing as PDF' })
  async briefingPdf(
    @CurrentOrg() org: { id: string },
    @CurrentUser() user: RequestUser,
    @Param('briefingId') briefingId: string,
    @Res() response: Response,
  ) {
    if (!isValidObjectId(briefingId)) {
      throw new BadRequestException('Invalid executive briefing id');
    }
    const briefing = await this.briefings.getById(
      org.id,
      user.id,
      user.role as UserRole,
      briefingId,
    );
    if (briefing.status !== ExecutiveBriefingStatus.READY) {
      throw new NotFoundException('This briefing is not ready yet');
    }
    const [organization, profile] = await Promise.all([
      this.organizations.findById(org.id, { name: 1, timezone: 1 }).lean().exec(),
      this.users.findById(user.id, { firstName: 1, lastName: 1, timezone: 1 }).lean().exec(),
    ]);
    const period = briefing.period as { start?: Date; timezone?: string } | undefined;
    const timezone = period?.timezone || profile?.timezone || organization?.timezone || 'UTC';
    const when = period?.start ? new Date(period.start) : new Date();
    // Today's live "needs your attention" list (rule-based: instant, no AI call).
    const attention = await this.attention
      .report(org.id, { name: profile?.firstName, timezone }, { useAi: false })
      .catch(() => null);
    const pdf = await this.pdf.render({
      attention,
      organizationName: organization?.name,
      recipientName: profile ? `${profile.firstName} ${profile.lastName}`.trim() : undefined,
      dateLabel: new Intl.DateTimeFormat('en-US', { timeZone: timezone, dateStyle: 'full' }).format(when),
      timezone,
      briefingType: String(briefing.briefingType),
      content: (briefing as { content?: Record<string, unknown> }).content ?? null,
    });
    response.status(200);
    response.setHeader('Content-Type', 'application/pdf');
    response.setHeader(
      'Content-Disposition',
      `attachment; filename="laura-briefing-${String(briefing.briefingType).toLowerCase()}-${localDateKey(when, timezone)}.pdf"`,
    );
    response.setHeader('Content-Length', String(pdf.length));
    response.setHeader('Cache-Control', 'private, no-store');
    response.end(pdf);
  }
}
