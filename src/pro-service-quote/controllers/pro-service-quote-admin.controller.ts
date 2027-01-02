import { BadRequestException, Body, Controller, Get, NotFoundException, Param, ParseEnumPipe, ParseUUIDPipe, Patch, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { PermissionENUM, ProServiceQuoteRead, ProServiceQuoteSettingsRead, QuoteStatusENUM, UpdateOrgProServiceConfigDTO, UpdateProServiceQuoteDTO, UpdateProServiceQuoteSettingsDTO, UpsertComponentIntegrationMinutesDTO } from '@kineticflux/shared-dto';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../../platform/guards/platformAdmin.guard.js';
import { ProServiceQuotesEnabledGuard } from '../guards/proServiceQuotesEnabled.guard.js';
import { ProServiceQuoteService } from '../services/pro-service-quote.service.js';
import { ProServiceQuoteSettingsService } from '../services/pro-service-quote-settings.service.js';
import { WebhookService } from '../services/webhook.service.js';
import { decryptSecret } from '../utils/encrypt-secret.js';
import { mapQuoteDomainError } from './quote-domain-error.mapper.js';

@ApiTags('Pro-Service Quotes (admin)')
@ApiBearerAuth()
// svc-29-F5: PlatformAdminGuard is defense-in-depth for this cross-org admin
// surface. Isolation was previously sound only because PermissionsRESTGuard
// relies on null-org semantics for PRO_SERVICE_QUOTE_ADMIN, but that's a
// single subtle invariant. The explicit guard enforces a platform-scoped role
// membership at the guard layer, matching all other platform/* controllers.
// NOTE: RoleMembership must be registered in pro-service-quote.module.ts's
// forFeature arms — PlatformAdminGuard injects the read replica.
@UseGuards(ProServiceQuotesEnabledGuard, AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
@Controller('admin/pro-service-quotes')
export class ProServiceQuoteAdminController {
  constructor(
    private readonly svc: ProServiceQuoteService,
    private readonly settings: ProServiceQuoteSettingsService,
    private readonly webhook: WebhookService,
  ) {}

  @Get()
  @ApiResponse({ status: 400, description: 'Malformed status, limit, or cursor.' })
  @ApiQuery({ name: 'status', required: false, enum: QuoteStatusENUM })
  @RequirePermissions(PermissionENUM.PRO_SERVICE_QUOTE_ADMIN)
  // proservicequ-1-4: same enum-shape guard as the org-facing list route — an
  // unrecognised `status` reached the Postgres enum comparison and 500'd with a
  // 22P02 instead of 400ing at the boundary.
  // `orgId` has the identical defect one argument over: it is compared against
  // the `organizationId` uuid column, so a non-uuid 500'd the same way the
  // cursor did before svc-30-F5. Guard the whole class, not just the reported
  // parameter.
  async listAll(
    @Query('status', new ParseEnumPipe(QuoteStatusENUM, { optional: true })) status: QuoteStatusENUM | undefined,
    @Query('orgId', new ParseUUIDPipe({ optional: true })) orgId: string | undefined,
    @Query('limit') limit = '50',
    @Query('cursor') cursor?: string,
  ) {
    const limitNum = Number(limit);
    if (!Number.isFinite(limitNum) || limitNum !== Math.trunc(limitNum)) {
      throw new BadRequestException('limit must be a finite integer');
    }
    // svc-30-F5: cursor is compared against a uuid column — validate shape to
    // return 400 instead of a Postgres 22P02 500.
    if (cursor !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cursor)) {
      throw new BadRequestException('cursor must be a valid UUID');
    }
    return this.svc.listAll({ status, orgId, limit: limitNum, cursor });
  }

  @Get('settings')
  @RequirePermissions(PermissionENUM.PRO_SERVICE_QUOTE_ADMIN)
  async getSettings(): Promise<ProServiceQuoteSettingsRead> {
    const row = await this.settings.readSingleton();
    return {
      defaultRateLowPerHour: row.defaultRateLowPerHour,
      defaultRateHighPerHour: row.defaultRateHighPerHour,
      webhookUrl: row.webhookUrl,
      hasWebhookSecret: row.webhookSecretEncrypted !== null,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  @Put('settings')
  @RequirePermissions(PermissionENUM.PRO_SERVICE_QUOTE_ADMIN)
  async putSettings(@Body() body: UpdateProServiceQuoteSettingsDTO, @CurrentUser() user: RequestUser): Promise<ProServiceQuoteSettingsRead> {
    const row = await this.settings.updateSingleton(user.sub, body);
    return {
      defaultRateLowPerHour: row.defaultRateLowPerHour,
      defaultRateHighPerHour: row.defaultRateHighPerHour,
      webhookUrl: row.webhookUrl,
      hasWebhookSecret: row.webhookSecretEncrypted !== null,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  @Post('settings/test-webhook')
  @RequirePermissions(PermissionENUM.PRO_SERVICE_QUOTE_ADMIN)
  async testWebhook() {
    const row = await this.settings.readSingleton();
    if (!row.webhookUrl || !row.webhookSecretEncrypted) {
      return { status: 'failed', detail: 'webhook_not_configured' };
    }
    const secret = decryptSecret(row.webhookSecretEncrypted, process.env.PRO_SERVICE_WEBHOOK_KEY!);
    const result = await this.webhook.deliver({
      quote: {
        id: `test-${Date.now()}`,
        organizationId: '00000000-0000-0000-0000-000000000000',
        flowId: null,
        requesterUserId: '00000000-0000-0000-0000-000000000000',
        estimatedMinutesLow: 0,
        estimatedMinutesHigh: 0,
        rateLowPerHour: null,
        rateHighPerHour: null,
        headlineSummary: 'Test webhook from kineticflux',
        narrative: 'This is a test payload.',
        conversationSummary: null,
      },
      orgName: 'Test Org',
      requesterEmail: null,
      baseUrl: process.env.WEB_BASE_URL ?? '',
      webhookUrl: row.webhookUrl,
      secret,
    });
    return result.ok ? { status: 'ok', statusCode: result.statusCode } : { status: 'failed', statusCode: result.statusCode, detail: result.detail };
  }

  @Get('component-minutes')
  @RequirePermissions(PermissionENUM.PRO_SERVICE_QUOTE_ADMIN)
  async listMinutes() {
    const rows = await this.settings.listComponentMinutes();
    return {
      items: rows.map((r) => ({
        componentName: r.componentName,
        minutesLow: r.minutesLow,
        minutesHigh: r.minutesHigh,
        updatedAt: r.updatedAt.toISOString(),
      })),
    };
  }

  @Put('component-minutes/:componentName')
  @RequirePermissions(PermissionENUM.PRO_SERVICE_QUOTE_ADMIN)
  async upsertMinutes(@Param('componentName') componentName: string, @Body() body: UpsertComponentIntegrationMinutesDTO, @CurrentUser() user: RequestUser) {
    const r = await this.settings.upsertComponentMinutes(componentName, user.sub, body);
    return {
      componentName: r.componentName,
      minutesLow: r.minutesLow,
      minutesHigh: r.minutesHigh,
      updatedAt: r.updatedAt.toISOString(),
    };
  }

  @Put('org-rate-overrides/:orgId')
  @RequirePermissions(PermissionENUM.PRO_SERVICE_QUOTE_ADMIN)
  async upsertOrgConfig(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() body: UpdateOrgProServiceConfigDTO) {
    const r = await this.settings.upsertOrgConfig(orgId, body);
    return {
      organizationId: r.organizationId,
      rateLowPerHour: r.rateLowPerHour,
      rateHighPerHour: r.rateHighPerHour,
      updatedAt: r.updatedAt.toISOString(),
    };
  }

  @Get(':id')
  @RequirePermissions(PermissionENUM.PRO_SERVICE_QUOTE_ADMIN)
  async getById(@Param('id', ParseUUIDPipe) id: string): Promise<ProServiceQuoteRead> {
    const row = await this.svc.getAny(id);
    if (!row) throw new NotFoundException('quote_not_found');
    return this.svc.toRead(row);
  }

  @Patch(':id')
  @ApiResponse({ status: 409, description: 'Illegal state transition.' })
  @RequirePermissions(PermissionENUM.PRO_SERVICE_QUOTE_ADMIN)
  async patch(@Param('id', ParseUUIDPipe) id: string, @Body() body: UpdateProServiceQuoteDTO, @CurrentUser() user: RequestUser): Promise<ProServiceQuoteRead> {
    // proservicequ-1-2: patchAdmin runs the SAME assertValidTransition the org
    // surface does, so an illegal admin transition must produce the same 409 —
    // unmapped it escaped as a 500. Shares one mapper with the org controller.
    try {
      return this.svc.toRead(await this.svc.patchAdmin({ quoteId: id, actorUserId: user.sub, body }));
    } catch (err) {
      mapQuoteDomainError(err);
      throw err;
    }
  }
}
