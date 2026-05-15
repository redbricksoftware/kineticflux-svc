import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  PermissionENUM,
  ProServiceQuoteRead,
  ProServiceQuoteSettingsRead,
  QuoteStatusENUM,
  UpdateOrgProServiceConfigDTO,
  UpdateProServiceQuoteDTO,
  UpdateProServiceQuoteSettingsDTO,
  UpsertComponentIntegrationMinutesDTO,
} from '@kineticflux/shared-dto';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { ProServiceQuoteService } from '../services/pro-service-quote.service';
import { ProServiceQuoteSettingsService } from '../services/pro-service-quote-settings.service';
import { WebhookService } from '../services/webhook.service';
import { decryptSecret } from '../utils/encrypt-secret';

@ApiTags('Pro-Service Quotes (admin)')
@ApiBearerAuth()
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@Controller('admin/pro-service-quotes')
export class ProServiceQuoteAdminController {
  constructor(
    private readonly svc: ProServiceQuoteService,
    private readonly settings: ProServiceQuoteSettingsService,
    private readonly webhook: WebhookService,
  ) {}

  @Get()
  @RequirePermissions(PermissionENUM.PRO_SERVICE_QUOTE_ADMIN)
  async listAll(
    @Query('status') status: QuoteStatusENUM | undefined,
    @Query('orgId') orgId: string | undefined,
    @Query('limit') limit = '50',
    @Query('cursor') cursor?: string,
  ) {
    return this.svc.listAll({ status, orgId, limit: Number(limit), cursor });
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
  async putSettings(
    @Body() body: UpdateProServiceQuoteSettingsDTO,
    @CurrentUser() user: RequestUser,
  ): Promise<ProServiceQuoteSettingsRead> {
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
      } as any,
      orgName: 'Test Org',
      requesterEmail: null,
      baseUrl: process.env.WEB_BASE_URL ?? '',
      webhookUrl: row.webhookUrl,
      secret,
    });
    return result.ok
      ? { status: 'ok', statusCode: result.statusCode }
      : { status: 'failed', statusCode: result.statusCode, detail: result.detail };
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
  async upsertMinutes(
    @Param('componentName') componentName: string,
    @Body() body: UpsertComponentIntegrationMinutesDTO,
    @CurrentUser() user: RequestUser,
  ) {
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
  async upsertOrgConfig(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Body() body: UpdateOrgProServiceConfigDTO,
  ) {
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
    return this.svc.toRead(row, null, null, null);
  }

  @Patch(':id')
  @RequirePermissions(PermissionENUM.PRO_SERVICE_QUOTE_ADMIN)
  async patch(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateProServiceQuoteDTO,
    @CurrentUser() user: RequestUser,
  ): Promise<ProServiceQuoteRead> {
    try {
      const saved = await this.svc.patchAdmin({ quoteId: id, actorUserId: user.sub, body });
      return this.svc.toRead(saved, null, null, null);
    } catch (err) {
      if (err instanceof Error && err.message === 'quote_not_found') {
        throw new NotFoundException('quote_not_found');
      }
      throw err;
    }
  }
}
