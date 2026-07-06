import { Body, Controller, DefaultValuePipe, Get, Param, ParseIntPipe, ParseUUIDPipe, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiCreatedResponse, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import type { Response } from 'express';
import { ConsentAcknowledgement, ConsentNotice, CreateConsentNoticeDTO, PermissionENUM, UpdateConsentNoticeDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { ConsentNoticeService } from '../services/consentNotice.service.js';

const ACK_CSV_HEADER = 'ackId,noticeId,noticeVersion,organizationId,userId,ackedByUserId,ackedByRole,frequency,createdAt';

@ApiTags('Consent')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks CONSENT_NOTICE_MANAGE.' })
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@RequirePermissions(PermissionENUM.CONSENT_NOTICE_MANAGE)
@Controller('admin/consent-notices')
export class ConsentNoticeAdminController {
  constructor(private readonly service: ConsentNoticeService) {}

  @Post()
  @ApiOperation({ summary: 'Create a consent notice', description: 'Creates a new DRAFT consent notice. Requires CONSENT_NOTICE_MANAGE.' })
  @ApiBody({ type: CreateConsentNoticeDTO })
  @ApiCreatedResponse({ type: ConsentNotice, description: 'Notice created (DRAFT).' })
  async create(@Body() body: CreateConsentNoticeDTO, @CurrentUser() user: RequestUser): Promise<ConsentNotice> {
    return this.service.create(body, user.sub);
  }

  @Get()
  @ApiOperation({ summary: 'List consent notices', description: 'Lists all consent notices in any status.' })
  @ApiOkResponse({ type: [ConsentNotice] })
  async list(): Promise<ConsentNotice[]> {
    return this.service.list();
  }

  @Get(':noticeId')
  @ApiOperation({ summary: 'Get a consent notice' })
  @ApiParam({ name: 'noticeId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: ConsentNotice })
  async findOne(@Param('noticeId', ParseUUIDPipe) noticeId: string): Promise<ConsentNotice> {
    return this.service.findOne(noticeId);
  }

  @Patch(':noticeId')
  @ApiOperation({ summary: 'Update a consent notice', description: 'Gate-shape fields are frozen once the notice leaves DRAFT.' })
  @ApiParam({ name: 'noticeId', type: String, format: 'uuid' })
  @ApiBody({ type: UpdateConsentNoticeDTO })
  @ApiOkResponse({ type: ConsentNotice })
  async update(@Param('noticeId', ParseUUIDPipe) noticeId: string, @Body() body: UpdateConsentNoticeDTO, @CurrentUser() user: RequestUser): Promise<ConsentNotice> {
    return this.service.update(noticeId, body, user.sub);
  }

  @Post(':noticeId/publish')
  @ApiOperation({ summary: 'Publish a consent notice', description: 'Moves a DRAFT notice to ACTIVE.' })
  @ApiParam({ name: 'noticeId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: ConsentNotice })
  async publish(@Param('noticeId', ParseUUIDPipe) noticeId: string, @CurrentUser() user: RequestUser): Promise<ConsentNotice> {
    return this.service.publish(noticeId, user.sub);
  }

  @Post(':noticeId/bump-version')
  @ApiOperation({ summary: 'Bump a consent notice version', description: 'Invalidates all prior acknowledgements against this notice.' })
  @ApiParam({ name: 'noticeId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: ConsentNotice })
  async bumpVersion(@Param('noticeId', ParseUUIDPipe) noticeId: string, @CurrentUser() user: RequestUser): Promise<ConsentNotice> {
    return this.service.bumpVersion(noticeId, user.sub);
  }

  @Post(':noticeId/archive')
  @ApiOperation({ summary: 'Archive a consent notice', description: 'Retires the notice — it stops gating and stops appearing as pending.' })
  @ApiParam({ name: 'noticeId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: ConsentNotice })
  async archive(@Param('noticeId', ParseUUIDPipe) noticeId: string, @CurrentUser() user: RequestUser): Promise<ConsentNotice> {
    return this.service.archive(noticeId, user.sub);
  }

  @Get(':noticeId/acknowledgements')
  @ApiOperation({ summary: 'List acknowledgements for a notice', description: 'Paginated audit listing; add ?format=csv for a CSV export.' })
  @ApiParam({ name: 'noticeId', type: String, format: 'uuid' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'pageSize', required: false, type: Number })
  @ApiQuery({ name: 'format', required: false, enum: ['csv'] })
  @ApiOkResponse({ description: 'JSON page by default, or a text/csv body when format=csv.' })
  async listAcknowledgements(
    @Param('noticeId', ParseUUIDPipe) noticeId: string,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('pageSize', new DefaultValuePipe(50), ParseIntPipe) pageSize: number,
    @Query('format') format: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ items: ConsentAcknowledgement[]; total: number } | string> {
    const { items, total } = await this.service.listAcknowledgements(noticeId, page, pageSize);

    if (format === 'csv') {
      res.type('text/csv');
      // Every field is a UUID, enum member, or ISO timestamp — none can
      // contain a comma or newline, so no CSV quoting/escaping is needed.
      const rows = items.map((ack) => [ack.ackId, ack.noticeId, ack.noticeVersion, ack.organizationId, ack.userId ?? '', ack.ackedByUserId, ack.ackedByRole, ack.frequency, ack.createdAt.toISOString()].join(','));
      return [ACK_CSV_HEADER, ...rows].join('\n');
    }

    return { items, total };
  }
}
