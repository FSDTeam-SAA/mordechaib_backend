import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiHeader,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { memoryStorage } from 'multer';
import { CurrentOrg } from '../../common/decorators/current-org.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { RawResponse } from '../../common/decorators/raw-response.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { UserRole } from '../../common/enums/user-role.enum';
import { AiServiceSecretGuard } from '../../common/guards/ai-service-secret.guard';
import { OrganizationGuard } from '../../common/guards/organization.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { RequestUser } from '../../common/types/request-context.type';
import { SearchKnowledgeDto } from './dto/search-knowledge.dto';
import {
  KnowledgeBaseService,
  MAX_KNOWLEDGE_FILE_BYTES,
} from './knowledge-base.service';

@ApiTags('Knowledge Base')
@ApiBearerAuth()
@Controller('knowledge-base/documents')
@UseGuards(OrganizationGuard)
export class KnowledgeBaseController {
  constructor(private readonly knowledge: KnowledgeBaseService) {}

  @Post()
  @UseGuards(RolesGuard)
  @Roles(UserRole.OWNER, UserRole.ADMIN)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { files: 1, fileSize: MAX_KNOWLEDGE_FILE_BYTES, fields: 3 },
    }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary', description: 'PDF, DOCX, TXT, MD or CSV, up to 15 MB' },
        title: { type: 'string' },
      },
      required: ['file'],
    },
  })
  @ApiOperation({
    summary:
      "Add a document to Laura's knowledge base (processed in the background; poll the document for READY)",
  })
  upload(
    @CurrentOrg() org: { id: string },
    @CurrentUser() user: RequestUser,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body('title') title?: string,
  ) {
    return this.knowledge.upload(org.id, user.id, file, title);
  }

  @Get()
  @ApiOperation({ summary: 'List knowledge-base documents' })
  list(@CurrentOrg() org: { id: string }) {
    return this.knowledge.list(org.id);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a knowledge-base document and its processing status' })
  get(@CurrentOrg() org: { id: string }, @Param('id') id: string) {
    return this.knowledge.get(org.id, id);
  }

  @Delete(':id')
  @UseGuards(RolesGuard)
  @Roles(UserRole.OWNER, UserRole.ADMIN)
  @ApiOperation({ summary: 'Remove a document from the knowledge base' })
  remove(@CurrentOrg() org: { id: string }, @Param('id') id: string) {
    return this.knowledge.remove(org.id, id);
  }
}

/** Semantic search for AI chat turns (service secret only). */
@ApiTags('AI Internal')
@Controller('ai-internal/organizations/:organizationId/knowledge')
@Public()
@UseGuards(AiServiceSecretGuard)
@ApiHeader({ name: 'x-ai-actions-secret', required: true })
export class AiKnowledgeController {
  constructor(private readonly knowledge: KnowledgeBaseService) {}

  @Post('search')
  @RawResponse()
  @ApiOperation({ summary: 'Top knowledge-base passages for a query embedding' })
  async search(
    @Param('organizationId') organizationId: string,
    @Body() dto: SearchKnowledgeDto,
  ) {
    await this.knowledge.assertActiveRequester(organizationId, dto.requesterUserId);
    return this.knowledge.search(organizationId, dto);
  }
}
