import { BadRequestException, Body, Controller, Delete, Get, HttpCode, HttpStatus, Logger, Param, ParseEnumPipe, ParseUUIDPipe, Patch, Post, Put, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiCreatedResponse, ApiForbiddenResponse, ApiNoContentResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { PermissionENUM } from '@kineticflux/shared-dto';
import type { Response } from 'express';
import { TierCreditRateDTO, PublishTierRateResponseDTO } from '@kineticflux/shared-dto/credit/tierCreditRate.dto';
import { MarginReadoutDTO } from '@kineticflux/shared-dto/credit/marginReadout.dto';
import { CreditReconciliationRowDTO } from '@kineticflux/shared-dto/credit/creditReconciliation.dto';
import { CreditPolicyDTO, UpdateCreditPolicyDTO } from '@kineticflux/shared-dto/token-svc/creditPolicy.dto';
import { PlanKeyENUM } from '@kineticflux/shared-dto/enums/planKey.enum';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser } from '../../auth/decorators/user.decorator.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { auditActorFields, auditActorOf } from '../../auth/helpers/auditActor.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { ObjectBodyPipe } from '../objectBody.pipe.js';
import { TokenSvcClientService } from '../services/token-svc-client.service.js';
import {
  BillingExportRunRowDTO,
  CreateCreditGrantDTO,
  CreateLlmDTO,
  CreateModelDTO,
  CreateOrgApiKeyDTO,
  CreateOrgDTO,
  CreditGrantRowDTO,
  CreditPegCurrentDTO,
  CreditPegRowDTO,
  LlmRowDTO,
  ModelPriceRowDTO,
  ModelRowDTO,
  OrgApiKeyIssuedDTO,
  OrgRowDTO,
  OrgWebhooksDTO,
  PublicLlmDTO,
  PublicModelDTO,
  SetModelPriceDTO,
  SystemEnvDTO,
  UpdateOrgDTO,
  UpdateOrgWebhooksDTO,
} from '../dto/index.js';

/**
 * Task 17b — mirrors org-token-svc.controller.ts's ISO-date guard for the
 * reconciliation route's optional from/to. Duplicated (rather than imported
 * from the sibling controller) because that helper is file-private there and
 * importing across controller files would create an unwanted coupling.
 */
const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,3})?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d))?$/;

function assertIsoDate(value: string, paramName: string): void {
  if (!ISO_DATE_RE.test(value)) {
    throw new BadRequestException(`${paramName} must be an ISO-8601 date (YYYY-MM-DD) or datetime`);
  }
}

/** An organization as token-svc returns it (`serializeOrganization`), of which the webhook routes use this part. */
type TokenSvcOrganizationWebhooks = Omit<OrgWebhooksDTO, 'orgId'> & { id: string };

function toOrgWebhooksDTO({ id, alertWebhookUrl, alertWebhookConfigured, billingWebhookUrl, billingWebhookConfigured, emailRecipients, billingExportDayOfMonth }: TokenSvcOrganizationWebhooks): OrgWebhooksDTO {
  return { orgId: id, alertWebhookUrl, alertWebhookConfigured, billingWebhookUrl, billingWebhookConfigured, emailRecipients, billingExportDayOfMonth };
}

/**
 * Admin proxy routes — gated by PLATFORM_ADMIN. Routes added by Plan 3 batch A.
 * Class-level guards: AccessTokenGuard validates the Bearer access token (the
 * passport 'jwt' strategy reads the Authorization header — only REFRESH tokens
 * live in a cookie); PermissionsRESTGuard enforces @RequirePermissions on each
 * handler.
 */
@ApiTags('Token-svc — Admin')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid Bearer access token.' })
@ApiForbiddenResponse({ description: 'Authenticated user lacks PLATFORM_ADMIN.' })
@Controller('admin/token-svc')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class AdminTokenSvcController {
  private readonly logger = new Logger(AdminTokenSvcController.name);

  constructor(
    protected readonly client: TokenSvcClientService,
    protected readonly events: KFEventEmitterV2,
    protected readonly config: ConfigService,
  ) {}

  // ─── T10: Org CRUD ──────────────────────────────────────────────────

  @Post('orgs')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Create a token-svc org' })
  @ApiCreatedResponse({ type: OrgRowDTO })
  async createOrg(@Body() body: CreateOrgDTO, @CurrentUser() user: RequestUser): Promise<OrgRowDTO> {
    const row = await this.client.adminPost<OrgRowDTO>('/v1/admin/organizations', body);
    this.events.emit('token_svc.org.created', { orgId: row.id, name: row.name, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Get('orgs')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List token-svc orgs' })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiOkResponse({ description: 'Paginated list (passthrough envelope from token-svc).' })
  async listOrgs(@Query('cursor') cursor?: string, @Query('limit') limit?: string): Promise<unknown> {
    return this.client.adminGet('/v1/admin/organizations', { cursor, limit });
  }

  @Get('orgs/:id')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Fetch one token-svc org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiOkResponse({ type: OrgRowDTO })
  @ApiNotFoundResponse({ description: 'No such org in token_svc.' })
  async getOrg(@Param('id', ParseUUIDPipe) id: string): Promise<OrgRowDTO> {
    return this.client.adminGet<OrgRowDTO>(`/v1/admin/organizations/${id}`);
  }

  @Patch('orgs/:id')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Update a token-svc org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiOkResponse({ type: OrgRowDTO })
  async updateOrg(@Param('id', ParseUUIDPipe) id: string, @Body() body: UpdateOrgDTO, @CurrentUser() user: RequestUser): Promise<OrgRowDTO> {
    const row = await this.client.adminPatch<OrgRowDTO>(`/v1/admin/organizations/${id}`, body);
    this.events.emit('token_svc.org.updated', { orgId: id, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  // ─── T11: API keys ───────────────────────────────────────────────────

  @Get('orgs/:id/api-keys')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List org API keys (no plaintext, no hash)' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiOkResponse({ description: 'Envelope: { items: ApiKeyRowDTO[] }.' })
  async listOrgApiKeys(@Param('id', ParseUUIDPipe) id: string): Promise<unknown> {
    return this.client.adminGet(`/v1/admin/organizations/${id}/api-keys`);
  }

  @Post('orgs/:id/api-keys')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Issue an org API key (plaintext returned exactly once)' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiCreatedResponse({ type: OrgApiKeyIssuedDTO })
  async issueOrgApiKey(@Param('id', ParseUUIDPipe) id: string, @Body() body: CreateOrgApiKeyDTO, @CurrentUser() user: RequestUser): Promise<OrgApiKeyIssuedDTO> {
    const row = await this.client.adminPost<OrgApiKeyIssuedDTO>(`/v1/admin/organizations/${id}/api-keys`, body);
    // Plaintext is in the response — never log it. Emit only the metadata (+ actor).
    this.events.emit('token_svc.api_key.issued', { orgId: id, keyId: row.id, keyPrefix: row.keyPrefix, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Delete('orgs/:id/api-keys/:keyId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Revoke an org API key' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiParam({ name: 'keyId', type: String, format: 'uuid' })
  @ApiNoContentResponse({ description: 'Key revoked.' })
  async revokeOrgApiKey(@Param('id', ParseUUIDPipe) id: string, @Param('keyId', ParseUUIDPipe) keyId: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.client.adminDelete(`/v1/admin/organizations/${id}/api-keys/${keyId}`);
    this.events.emit('token_svc.api_key.revoked', { orgId: id, keyId, ...auditActorFields(auditActorOf(user)) });
  }

  /**
   * Flux D Task 9 — full-body credit-policy write (plan "route C"): the
   * PLATFORM_ADMIN-only counterpart to OrgTokenSvcController.updateCreditPolicy,
   * which enforces the same field split at the org-scoped route instead. Unlike
   * that proxy, no field-level split is needed here — PLATFORM_ADMIN may set
   * every UpdateCreditPolicyDTO field, including thresholdPercents.
   */
  @Patch('orgs/:id/credit/policy')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: "Update an org's credit policy (full billing-terms + thresholdPercents write)" })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiBody({ type: UpdateCreditPolicyDTO })
  @ApiOkResponse({ type: CreditPolicyDTO })
  async updateCreditPolicy(@Param('id', ParseUUIDPipe) id: string, @Body() body: UpdateCreditPolicyDTO, @CurrentUser() user: RequestUser): Promise<CreditPolicyDTO> {
    const row = await this.client.adminPatch<CreditPolicyDTO>(`/v1/admin/organizations/${id}/credit/policy`, body);
    this.events.emit('token_svc.credit_policy.updated', { orgId: id, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  /**
   * FLUX-UX-3 C2 (T5) — the ops manual credit-grant capability: give (or claw
   * back from, via a negative amountCredits) an org's balance without a Stripe
   * payment. token-svc always records `source: ADJUSTMENT` (plan correction K3
   * — no new enum member) and `metadata.kind: 'OPS_ADJUSTMENT'` for provenance.
   *
   * `actorUserId` is deliberately NOT part of `CreateCreditGrantDTO` (the
   * caller-facing body) — it is derived here from the verified JWT and threaded
   * into the forwarded body, so the audit trail (both this durable svc row AND
   * token-svc's grant-row metadata) always names the real acting admin, never a
   * caller-supplied value.
   */
  @Post('orgs/:id/credit/grants')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: "Issue (or claw back) an ops credit grant for an org (source=ADJUSTMENT, metadata.kind='OPS_ADJUSTMENT')." })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiBody({ type: CreateCreditGrantDTO })
  @ApiCreatedResponse({ type: CreditGrantRowDTO })
  async issueCreditGrant(@Param('id', ParseUUIDPipe) id: string, @Body() body: CreateCreditGrantDTO, @CurrentUser() user: RequestUser): Promise<CreditGrantRowDTO> {
    const row = await this.client.adminPost<CreditGrantRowDTO>(`/v1/admin/organizations/${id}/credit/grants`, { ...body, actorUserId: user.sub });
    // A financial mutation is exactly the case the platform audit trail exists
    // for, so this event carries a real actor (as do all the mutation routes in
    // this controller — see auditActorFields/auditActorOf, SVC-SEC-141).
    this.events.emit('token_svc.credit_grant.created', { orgId: id, grantId: row.id, amountCredits: row.amountCredits, actorUserId: user.sub, actorRole: 'PLATFORM_ADMIN' });
    return row;
  }

  @Get('orgs/:id/webhooks')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Alert + billing webhook settings of an org. A secret is never returned, only whether one is stored' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiOkResponse({ type: OrgWebhooksDTO })
  @ApiNotFoundResponse({ description: 'No such org in token_svc.' })
  async getWebhooks(@Param('id', ParseUUIDPipe) id: string): Promise<OrgWebhooksDTO> {
    return toOrgWebhooksDTO(await this.client.adminGet<TokenSvcOrganizationWebhooks>(`/v1/admin/organizations/${id}`));
  }

  @Put('orgs/:id/webhooks')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Set alert + billing webhook URLs/secrets and email recipients' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiOkResponse({ type: OrgWebhooksDTO })
  async putWebhooks(@Param('id', ParseUUIDPipe) id: string, @Body() body: UpdateOrgWebhooksDTO, @CurrentUser() user: RequestUser): Promise<OrgWebhooksDTO> {
    const organization = await this.client.adminPut<TokenSvcOrganizationWebhooks>(`/v1/admin/organizations/${id}/webhooks`, body);
    this.events.emit('token_svc.webhooks.updated', { orgId: id, ...auditActorFields(auditActorOf(user)) });
    return toOrgWebhooksDTO(organization);
  }

  // ─── T13: Catalog mutations ──────────────────────────────────────────

  @Post('catalog/llms')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Create a new LLM in the catalog' })
  @ApiCreatedResponse({ type: LlmRowDTO })
  async createLlm(@Body() body: CreateLlmDTO, @CurrentUser() user: RequestUser): Promise<LlmRowDTO> {
    const row = await this.client.adminPost<LlmRowDTO>('/v1/admin/catalog/llms', body);
    this.events.emit('token_svc.llm.created', { llmId: row.id, slug: row.slug, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Post('catalog/models')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Create a new model under an LLM' })
  @ApiCreatedResponse({ type: ModelRowDTO })
  async createModel(@Body() body: CreateModelDTO, @CurrentUser() user: RequestUser): Promise<ModelRowDTO> {
    const row = await this.client.adminPost<ModelRowDTO>('/v1/admin/catalog/models', body);
    this.events.emit('token_svc.model.created', { modelId: row.id, llmId: row.llmId, slug: row.slug, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Post('catalog/models/:id/prices')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Insert a new effective-dated price (closes the prior price)' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiCreatedResponse({ type: ModelPriceRowDTO })
  async setModelPrice(@Param('id', ParseUUIDPipe) id: string, @Body() body: SetModelPriceDTO, @CurrentUser() user: RequestUser): Promise<ModelPriceRowDTO> {
    const row = await this.client.adminPost<ModelPriceRowDTO>(`/v1/admin/catalog/models/${id}/prices`, body);
    this.events.emit('token_svc.model_price.set', { modelId: id, priceId: row.id, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  // ─── T14: Billing-export trigger ────────────────────────────────────

  @Post('orgs/:id/billing-export/run')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Trigger a billing-export run for a YYYY-MM period (idempotent)' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiQuery({ name: 'period', required: true, type: String, example: '2026-04' })
  @ApiCreatedResponse({ type: BillingExportRunRowDTO })
  async triggerBillingExport(@Param('id', ParseUUIDPipe) id: string, @Query('period') period: string, @CurrentUser() user: RequestUser): Promise<BillingExportRunRowDTO> {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period ?? '')) {
      throw new BadRequestException('period must be YYYY-MM');
    }
    // Pass period via query params so axios handles encoding rather than via URL-string interpolation.
    const row = await this.client.adminPost<BillingExportRunRowDTO>(`/v1/admin/organizations/${id}/billing-export/run`, undefined, { period });
    this.events.emit('token_svc.billing_export.triggered', { orgId: id, period, runId: row.id, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  // ─── T15: Admin usage history ────────────────────────────────────────

  @Get('orgs/:id/usage')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List paginated raw usage events for an org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiQuery({ name: 'from', required: false, type: String })
  @ApiQuery({ name: 'to', required: false, type: String })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  async adminListUsage(@Param('id', ParseUUIDPipe) id: string, @Query('from') from?: string, @Query('to') to?: string, @Query('cursor') cursor?: string): Promise<unknown> {
    return this.client.adminGet(`/v1/admin/organizations/${id}/usage`, { from, to, cursor });
  }

  // ─── T19: System env (synthesized) ──────────────────────────────────

  @Get('system/env')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: "Read the proxy module's configured environment (no secrets)" })
  @ApiOkResponse({ type: SystemEnvDTO })
  systemEnv(): Promise<SystemEnvDTO> {
    return Promise.resolve({
      baseUrl: this.config.get<string>('TOKEN_SVC_BASE_URL') ?? '',
      timeoutMs: Number(this.config.get<string>('TOKEN_SVC_TIMEOUT_MS') ?? '10000'),
    });
  }

  // ─── T20: System admin-keys list ────────────────────────────────────

  @Get('system/admin-keys')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List admin API keys (no plaintext)' })
  @ApiOkResponse({ description: 'Envelope: { items: AdminApiKeyRowDTO[] }.' })
  async systemAdminKeys(): Promise<unknown> {
    return this.client.adminGet('/v1/admin/api-keys', { scope: 'ADMIN' });
  }

  // ─── T21: Cross-org billing-exports list ────────────────────────────

  @Get('billing-exports')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List billing-export runs across all orgs' })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({ name: 'status', required: false, type: String })
  @ApiQuery({ name: 'orgId', required: false, format: 'uuid', description: 'Only the runs of this organization' })
  async listBillingExports(@Query('cursor') cursor?: string, @Query('status') status?: string, @Query('orgId', new ParseUUIDPipe({ optional: true })) orgId?: string, @Query() query: Record<string, unknown> = {}): Promise<unknown> {
    // Such as `orgId[]`: it would be ignored, and all organizations shown.
    if (Object.keys(query).some((name) => name !== 'orgId' && name.startsWith('orgId'))) throw new BadRequestException('orgId takes one id: ?orgId=<uuid>');
    return this.client.adminGet('/v1/admin/billing-exports', { cursor, status, orgId });
  }

  // ─── CAT-2: Admin catalog list routes ───────────────────────────────
  // NOTE: These proxy the *public* catalog shape (PublicLlmDTO/PublicModelDTO)
  // because token-svc has no admin-shaped catalog list endpoint. As a result,
  // retired/inactive entries that exist only in the admin catalog rows won't
  // appear here — that would require a token-svc enhancement (out of scope).

  @Get('catalog/llms')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List catalog LLMs (admin)' })
  @ApiOkResponse({ description: 'Envelope: { items: PublicLlmDTO[], nextCursor }.' })
  async listCatalogLlms(): Promise<{ items: PublicLlmDTO[]; nextCursor: string | null }> {
    return this.client.adminGet<{ items: PublicLlmDTO[]; nextCursor: string | null }>('/v1/catalog/llms');
  }

  @Get('catalog/models')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List catalog models (admin, filterable by llm slug)' })
  @ApiQuery({ name: 'llm', required: false, type: String })
  @ApiOkResponse({ description: 'Envelope: { items: PublicModelDTO[], nextCursor }.' })
  async listCatalogModels(@Query('llm') llm?: string): Promise<{ items: PublicModelDTO[]; nextCursor: string | null }> {
    return this.client.adminGet<{ items: PublicModelDTO[]; nextCursor: string | null }>('/v1/catalog/models', { llm });
  }

  // ─── T22: Catalog price history ─────────────────────────────────────

  @Get('catalog/models/:id/prices')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Price history for a model (newest first)' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiOkResponse({ description: 'Envelope: { items: ModelPriceRowDTO[], nextCursor: string | null }.' })
  async modelPriceHistory(@Param('id', ParseUUIDPipe) id: string): Promise<{ items: ModelPriceRowDTO[]; nextCursor: string | null }> {
    return this.client.adminGet<{ items: ModelPriceRowDTO[]; nextCursor: string | null }>(`/v1/admin/catalog/models/${id}/prices`);
  }

  // ─── CSV stream pass-through ─────────────────────────────────────────

  @Get('orgs/:id/exports/:exportId.csv')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Stream the line-item CSV for a billing-export run' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiParam({ name: 'exportId', type: String, format: 'uuid' })
  async exportCsv(@Param('id', ParseUUIDPipe) id: string, @Param('exportId', ParseUUIDPipe) exportId: string, @Res() res: Response): Promise<void> {
    const upstream = await this.client.adminStream(`/v1/admin/organizations/${id}/exports/${exportId}.csv`);
    const contentType = (upstream.headers['content-type'] as string | undefined) ?? 'text/csv';
    const disposition = (upstream.headers['content-disposition'] as string | undefined) ?? `attachment; filename="${exportId}.csv"`;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', disposition);

    // svc-34-F1: wire error handling and client-disconnect teardown so upstream
    // sockets are not leaked when the token-svc stream errors mid-transfer or
    // the client disconnects.
    //
    // — upstream 'error': destroy both streams. While nothing has been flushed
    //   (`!headersSent`) the CSV headers set above are still RETRACTABLE — they
    //   are buffered on the response, not on the wire — so retract them before
    //   the 502; otherwise the browser saves the words "upstream error" as
    //   <exportId>.csv. Once headers ARE on the wire, the only honest signal
    //   left is an abrupt destroy (a truncated body).
    // — res 'close': client disconnected — destroy the upstream Readable so its
    //   socket is released immediately rather than draining into /dev/null.
    upstream.data.on('error', (err: Error) => {
      this.logger.warn(`exportCsv upstream stream error exportId=${exportId}: ${err.message}`);
      if (!res.headersSent) {
        res.removeHeader('Content-Disposition');
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.status(502).end('upstream error');
      } else {
        res.destroy();
      }
      upstream.data.destroy();
    });

    res.on('close', () => {
      upstream.data.destroy();
    });
    // The client went away before token-svc answered: that 'close' has passed already (svc-917-01).
    if (res.destroyed) {
      upstream.data.destroy();
      return;
    }

    // Node Readable (axios responseType: 'stream') → express response.
    upstream.data.pipe(res);
  }

  // ─── Task 17b: credit pricing — peg / tier-rate authoring / publish / margin readout / reconciliation ───

  /**
   * The peg and the two tier-rate routes below are the most financially
   * consequential writes in this controller — they change what every tenant is
   * charged — so each emits a `token_svc.*` audit event like its sibling
   * mutations. The acting admin is threaded from the verified JWT (never a
   * caller-supplied field), but NO `actorRole` is asserted: unlike the
   * PLATFORM_ADMIN-gated routes above, these are gated on
   * FLUX_PRICING_CONFIGURE, which a non-platform pricing role can also hold.
   * MutationAuditConsumer records 'UNKNOWN' for a real actor whose role the
   * emitter did not claim, which is the honest value here.
   */
  @Post('credit/peg')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.FLUX_PRICING_CONFIGURE)
  @ApiOperation({ summary: 'Set a new effective-dated credit peg (append-only — never updates an existing row)' })
  @ApiCreatedResponse({ type: CreditPegRowDTO })
  async setCreditPeg(@Body() body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<CreditPegRowDTO> {
    // Thin passthrough: token-svc's SetPegDTO validates the body shape — this proxy
    // does not duplicate that validation.
    const row = await this.client.adminPost<CreditPegRowDTO>('/v1/admin/credit/peg', body);
    this.events.emit('token_svc.credit_peg.set', { pegId: row?.id ?? null, creditValueMicroCents: row?.creditValueMicroCents ?? null, effectiveFrom: row?.effectiveFrom ?? null, actorUserId: user.sub });
    return row;
  }

  @Get('credit/peg')
  @RequirePermissions(PermissionENUM.FLUX_PRICING_VIEW)
  @ApiOperation({ summary: 'Currently-effective credit peg' })
  @ApiOkResponse({ type: CreditPegCurrentDTO })
  async getCreditPeg(): Promise<CreditPegCurrentDTO> {
    return this.client.adminGet<CreditPegCurrentDTO>('/v1/admin/credit/peg');
  }

  @Post('credit/tier-rates')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.FLUX_PRICING_CONFIGURE)
  @ApiOperation({ summary: 'Create a DRAFT tier rate card' })
  @ApiCreatedResponse({ type: TierCreditRateDTO })
  async createTierRate(@Body() body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<TierCreditRateDTO> {
    const row = await this.client.adminPost<TierCreditRateDTO>('/v1/admin/credit/tier-rates', body);
    this.events.emit('token_svc.tier_rate.created', { rateId: row?.id ?? null, tierKey: row?.tierKey ?? null, version: row?.version ?? null, actorUserId: user.sub });
    return row;
  }

  @Get('credit/tier-rates/drafts')
  @RequirePermissions(PermissionENUM.FLUX_PRICING_VIEW)
  @ApiOperation({ summary: 'Every DRAFT tier rate card with its id, newest first' })
  @ApiOkResponse({ description: 'token-svc {items,nextCursor} list envelope, passed through unchanged.' })
  async tierRateDrafts(): Promise<{ items: TierCreditRateDTO[]; nextCursor: null }> {
    return this.client.adminGet<{ items: TierCreditRateDTO[]; nextCursor: null }>('/v1/admin/credit/tier-rates/drafts');
  }

  @Patch('credit/tier-rates/:id')
  @RequirePermissions(PermissionENUM.FLUX_PRICING_CONFIGURE)
  @ApiOperation({
    summary:
      'Edit a DRAFT tier rate card: only the fields that are given change, not tierKey or version. 409 once it is published. With `expectedRevision` only the draft that was read: 409 TIER_DRAFT_CHANGED otherwise, with it as it is now in `current`.',
  })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiOkResponse({ type: TierCreditRateDTO })
  async updateTierRate(@Param('id', ParseUUIDPipe) id: string, @Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<TierCreditRateDTO> {
    const row = await this.client.adminPatch<TierCreditRateDTO>(`/v1/admin/credit/tier-rates/${id}`, body);
    this.events.emit('token_svc.tier_rate.draft_updated', { rateId: id, tierKey: row?.tierKey ?? null, version: row?.version ?? null, fields: Object.keys(body).filter((name) => name !== 'expectedRevision'), actorUserId: user.sub });
    return row;
  }

  @Delete('credit/tier-rates/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.FLUX_PRICING_CONFIGURE)
  @ApiOperation({ summary: 'Delete a DRAFT tier rate card, so that its version can be used again. 409 once it is published.' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async deleteTierRate(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: RequestUser): Promise<void> {
    const row = await this.client.adminDelete<Pick<TierCreditRateDTO, 'tierKey' | 'version'> | undefined>(`/v1/admin/credit/tier-rates/${id}`);
    this.events.emit('token_svc.tier_rate.draft_deleted', { rateId: id, tierKey: row?.tierKey ?? null, version: row?.version ?? null, actorUserId: user.sub });
  }

  @Post('credit/tier-rates/:id/publish')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.FLUX_PRICING_CONFIGURE)
  @ApiOperation({
    summary: 'Publish a DRAFT tier rate card — snapshots the blended margin + model price id (immutable thereafter). With `expectedRevision` only the draft that was read: 409 TIER_DRAFT_CHANGED otherwise, with it as it is now in `current`.',
  })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiCreatedResponse({ type: PublishTierRateResponseDTO })
  async publishTierRate(@Param('id', ParseUUIDPipe) id: string, @Body() body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<PublishTierRateResponseDTO> {
    const response = await this.client.adminPost<PublishTierRateResponseDTO>(`/v1/admin/credit/tier-rates/${id}/publish`, body);
    // Publish is the irreversible step (the rate card and its blended margin are
    // immutable thereafter), so the snapshot goes in the audit payload. Read the
    // nested fields defensively: the write has already committed upstream, and a
    // shape surprise must not turn a successful publish into a 500.
    this.events.emit('token_svc.tier_rate.published', {
      rateId: id,
      tierKey: response?.rate?.tierKey ?? null,
      version: response?.rate?.version ?? null,
      blendedMarginBps: response?.rate?.computedBlendedMarginBps ?? response?.marginReadout?.blendedMarginBps ?? null,
      actorUserId: user.sub,
    });
    return response;
  }

  @Get('credit/tier-rates/:id/margin-readout')
  @RequirePermissions(PermissionENUM.FLUX_PRICING_VIEW)
  @ApiOperation({ summary: 'Margin readout for a tier rate card (works both pre- and post-publish)' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiOkResponse({ type: MarginReadoutDTO })
  async tierRateMarginReadout(@Param('id', ParseUUIDPipe) id: string): Promise<MarginReadoutDTO> {
    return this.client.adminGet<MarginReadoutDTO>(`/v1/admin/credit/tier-rates/${id}/margin-readout`);
  }

  @Get('credit/reconciliation')
  @RequirePermissions(PermissionENUM.FLUX_PRICING_VIEW)
  @ApiOperation({ summary: 'Realized-margin reconciliation: revenue (credits at peg) vs. actual provider cost, optionally grouped' })
  @ApiQuery({ name: 'orgId', required: false, type: String, format: 'uuid' })
  @ApiQuery({ name: 'from', required: false, type: String, description: 'ISO-8601 lower bound (inclusive)' })
  @ApiQuery({ name: 'to', required: false, type: String, description: 'ISO-8601 upper bound (exclusive)' })
  @ApiQuery({ name: 'groupBy', required: false, enum: ['tier', 'org', 'period'] })
  @ApiOkResponse({ type: [CreditReconciliationRowDTO] })
  async creditReconciliation(@Query('orgId', new ParseUUIDPipe({ optional: true })) orgId?: string, @Query('from') from?: string, @Query('to') to?: string, @Query('groupBy') groupBy?: string): Promise<CreditReconciliationRowDTO[]> {
    if (from) assertIsoDate(from, 'from');
    if (to) assertIsoDate(to, 'to');
    return this.client.adminGet<CreditReconciliationRowDTO[]>('/v1/admin/credit/reconciliation', { orgId, from, to, groupBy });
  }

  // ─── Task 7 (Flux Credit C): billing platform-admin proxy ──────────────────
  // token-svc side (v1/admin/billing/*) is a separate controller from the
  // org-scoped v1/organizations/:orgId/billing/* one — plan-catalog edits,
  // Enterprise negotiated terms, and promo minting are all PLATFORM_ADMIN-only.

  @Get('billing/plans')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List the billing plan catalog (Team/Enterprise)' })
  async billingPlans(): Promise<unknown> {
    return this.client.adminGet('/v1/admin/billing/plans');
  }

  @Patch('billing/plans/:key')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Edit a billing plan catalog entry' })
  @ApiParam({ name: 'key', enum: PlanKeyENUM })
  async updateBillingPlan(@Param('key', new ParseEnumPipe(PlanKeyENUM)) key: PlanKeyENUM, @Body() body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPatch(`/v1/admin/billing/plans/${key}`, body);
    this.events.emit('token_svc.billing_plan.updated', { key, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Put('billing/organizations/:orgId/enterprise-terms')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: "Set an org's Enterprise negotiated billing terms" })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiBody({ description: 'SetEnterpriseTermsDTO' })
  async setEnterpriseTerms(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    // Thin passthrough: token-svc validates the body shape — this proxy does not
    // duplicate that validation. `body` is deliberately typed Record<string,
    // unknown> rather than the SetEnterpriseTermsDTO interface: an interface has
    // no runtime metatype, so a class-validator @Body() annotated with it would
    // erase to Object and the global forbidNonWhitelisted ValidationPipe would
    // validate nothing while still reading as validated (roulette 1-3).
    const row = await this.client.adminPut(`/v1/admin/billing/organizations/${orgId}/enterprise-terms`, body);
    this.events.emit('token_svc.enterprise_terms.updated', { orgId, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Delete('billing/organizations/:orgId/enterprise-terms')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({
    summary: "End an org's Enterprise plan",
    description:
      'The org gets the terms of the Team plan and is cancelled until it subscribes; until this is done, it cannot subscribe to Team online. No change for an org on Team. 409 SUBSCRIPTION_EXISTS while Stripe still bills a subscription: cancel that one first.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiNoContentResponse({ description: 'The org is on the Team plan.' })
  async endEnterprisePlan(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.client.adminDelete(`/v1/admin/billing/organizations/${orgId}/enterprise-terms`);
    this.events.emit('token_svc.enterprise_plan.ended', { orgId, ...auditActorFields(auditActorOf(user)) });
  }

  @Post('billing/promo-codes')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Mint a Stripe promo code (percent-off or amount-off)' })
  @ApiBody({ description: 'MintPromoCodeDTO' })
  async mintPromoCode(@Body() body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    // Thin passthrough (see setEnterpriseTerms above for why body is
    // Record<string, unknown> rather than the MintPromoCodeDTO interface —
    // roulette 1-3). `code` is narrowed defensively for the emit only; the
    // forwarded body is untouched. Only string/number/boolean go through
    // String() — an object would stringify to the useless '[object Object]'.
    const rawCode = body['code'];
    const code = typeof rawCode === 'string' ? rawCode : typeof rawCode === 'number' || typeof rawCode === 'boolean' ? String(rawCode) : '';
    const row = await this.client.adminPost('/v1/admin/billing/promo-codes', body);
    this.events.emit('token_svc.promo_code.minted', { code, ...auditActorFields(auditActorOf(user)) });
    return row;
  }
}
