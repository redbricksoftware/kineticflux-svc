import { BadRequestException, Body, Controller, Delete, Get, HttpCode, HttpStatus, Logger, Param, ParseEnumPipe, ParseUUIDPipe, Patch, Post, Put, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiCreatedResponse, ApiForbiddenResponse, ApiNoContentResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { isUUID } from 'class-validator';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { isPublicUrlLiteral } from '@kineticflux/shared-dto/validators/isPublicUrl.validator';
import type { OrgDescendantRowDTO, OrgEncryptionKeyStatusDTO, OrgTreeNodeDTO, PageResultDTO } from '@redbricksoftware/token-svc-sdk/types';
import type { Response } from 'express';
import { TierCreditRateDTO, PublishTierRateResponseDTO } from '@kineticflux/shared-dto/credit/tierCreditRate.dto';
import { MarginReadoutDTO } from '@kineticflux/shared-dto/credit/marginReadout.dto';
import { CreditReconciliationRowDTO } from '@kineticflux/shared-dto/credit/creditReconciliation.dto';
import { CreditPolicyDTO, UpdateCreditPolicyDTO } from '../dto/creditPolicy.dto.js';
import { PlanKeyENUM } from '@kineticflux/shared-dto/enums/planKey.enum';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser } from '../../auth/decorators/user.decorator.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { auditActorFields, auditActorOf } from '../../auth/helpers/auditActor.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { ObjectBodyPipe } from '../objectBody.pipe.js';
import { pathSegment } from '../../shared/http/pathSegment.js';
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
  ReparentOrgDTO,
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

function toOrgWebhooksDTO({ id, alertWebhookUrl, alertWebhookConfigured, alertEventFilter, billingWebhookUrl, billingWebhookConfigured, emailRecipients, billingExportDayOfMonth }: TokenSvcOrganizationWebhooks): OrgWebhooksDTO {
  return {
    orgId: id,
    alertWebhookUrl,
    alertWebhookConfigured,
    ...(alertEventFilter !== undefined ? { alertEventFilter } : {}),
    billingWebhookUrl,
    billingWebhookConfigured,
    emailRecipients,
    billingExportDayOfMonth,
  };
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

  // ─── Org hierarchy & encryption key ──────────────────────────────────

  @Get('orgs/:id/tree')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Get the full organization hierarchy tree rooted at :id' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async getOrgTree(@Param('id', ParseUUIDPipe) id: string): Promise<OrgTreeNodeDTO> {
    return this.client.adminGet<OrgTreeNodeDTO>(`/v1/admin/organizations/${id}/tree`);
  }

  @Get('orgs/:id/descendants')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List an organization and all of its descendants' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async listOrgDescendants(@Param('id', ParseUUIDPipe) id: string): Promise<PageResultDTO<OrgDescendantRowDTO>> {
    return this.client.adminGet<PageResultDTO<OrgDescendantRowDTO>>(`/v1/admin/organizations/${id}/descendants`);
  }

  @Post('orgs/:id/reparent')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Reparent a token-svc org (null promotes to root)' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiBody({ type: ReparentOrgDTO })
  @ApiOkResponse({ type: OrgRowDTO })
  async reparentOrg(@Param('id', ParseUUIDPipe) id: string, @Body() body: ReparentOrgDTO, @CurrentUser() user: RequestUser): Promise<OrgRowDTO> {
    const parentOrgId = body?.parentOrgId;
    if (parentOrgId !== null && !isUUID(parentOrgId)) {
      throw new BadRequestException('parentOrgId must be a valid UUID or null');
    }
    const row = await this.client.adminPost<OrgRowDTO>(`/v1/admin/organizations/${id}/reparent`, { parentOrgId });
    this.events.emit('token_svc.org.reparented', { orgId: id, parentOrgId, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Get('orgs/:id/encryption-key')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Get per-tenant encryption key metadata (no key material)' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async getOrgEncryptionKey(@Param('id', ParseUUIDPipe) id: string): Promise<OrgEncryptionKeyStatusDTO> {
    return this.client.adminGet<OrgEncryptionKeyStatusDTO>(`/v1/organizations/${id}/encryption-key`);
  }

  @Post('orgs/:id/encryption-key/rotate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Rotate (re-wrap) the organization DEK under the active KEK' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async rotateOrgEncryptionKey(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: RequestUser): Promise<OrgEncryptionKeyStatusDTO> {
    const row = await this.client.adminPost<OrgEncryptionKeyStatusDTO>(`/v1/organizations/${id}/encryption-key/rotate`, {});
    this.events.emit('token_svc.org.encryption_key_rotated', { orgId: id, keyVersion: row?.keyVersion ?? null, ...auditActorFields(auditActorOf(user)) });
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

  @Get('orgs/:id/webhooks/deliveries')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List alert webhook deliveries for an org (cursor-paginated)' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({ name: 'eventType', required: false, type: String })
  @ApiQuery({ name: 'status', required: false, type: String })
  async listWebhookDeliveries(@Param('id', ParseUUIDPipe) id: string, @Query('limit') limit?: string, @Query('cursor') cursor?: string, @Query('eventType') eventType?: string, @Query('status') status?: string): Promise<unknown> {
    return this.client.adminGet(`/v1/admin/organizations/${id}/webhooks/deliveries`, { limit, cursor, eventType, status });
  }

  @Post('orgs/:id/webhooks/deliveries/:deliveryId/replay')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Replay a previously logged webhook delivery with a fresh signature' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiParam({ name: 'deliveryId', type: String, format: 'uuid' })
  async replayWebhookDelivery(@Param('id', ParseUUIDPipe) id: string, @Param('deliveryId', ParseUUIDPipe) deliveryId: string, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPost(`/v1/admin/organizations/${id}/webhooks/deliveries/${deliveryId}/replay`, {});
    this.events.emit('token_svc.webhook_delivery.replayed', { orgId: id, deliveryId, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Post('orgs/:id/webhooks/test')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Send a signed webhook.test ping to the org alertWebhookUrl' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async testWebhook(@Param('id', ParseUUIDPipe) id: string, @Body() body: Record<string, unknown> = {}, @CurrentUser() user: RequestUser): Promise<unknown> {
    const result = await this.client.adminPost(`/v1/admin/organizations/${id}/webhooks/test`, body);
    this.events.emit('token_svc.webhook.tested', { orgId: id, ...auditActorFields(auditActorOf(user)) });
    return result;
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
  @ApiQuery({ name: 'limit', required: false, type: Number })
  async adminListUsage(@Param('id', ParseUUIDPipe) id: string, @Query('from') from?: string, @Query('to') to?: string, @Query('cursor') cursor?: string, @Query('limit') limit?: string): Promise<unknown> {
    return this.client.adminGet(`/v1/admin/organizations/${id}/usage`, { from, to, cursor, ...(limit !== undefined ? { limit } : {}) });
  }

  @Get('orgs/:id/usage/rollups')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Daily usage rollups for an org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiQuery({ name: 'from', required: true, type: String })
  @ApiQuery({ name: 'to', required: true, type: String })
  @ApiQuery({ name: 'granularity', required: false, type: String })
  async adminUsageRollups(@Param('id', ParseUUIDPipe) id: string, @Query('from') from: string, @Query('to') to: string, @Query('granularity') granularity?: string): Promise<unknown> {
    assertIsoDate(from, 'from');
    assertIsoDate(to, 'to');
    return this.client.adminGet(`/v1/admin/usage/${id}/rollups`, { from, to, ...(granularity ? { granularity } : {}) });
  }

  @Get('orgs/:id/usage/breakdown')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Usage cost breakdown by VENDOR or MODEL for an org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiQuery({ name: 'from', required: true, type: String })
  @ApiQuery({ name: 'to', required: true, type: String })
  @ApiQuery({ name: 'by', required: true, type: String })
  async adminUsageBreakdown(@Param('id', ParseUUIDPipe) id: string, @Query('from') from: string, @Query('to') to: string, @Query('by') by: string): Promise<unknown> {
    assertIsoDate(from, 'from');
    assertIsoDate(to, 'to');
    return this.client.adminGet(`/v1/admin/usage/${id}/breakdown`, { from, to, by });
  }

  @Get('orgs/:id/credit/policy')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: "Get an org's effective credit policy" })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiOkResponse({ type: CreditPolicyDTO })
  async getCreditPolicy(@Param('id', ParseUUIDPipe) id: string): Promise<CreditPolicyDTO> {
    return this.client.adminGet<CreditPolicyDTO>(`/v1/admin/organizations/${id}/credit/policy`);
  }

  @Put('orgs/:id/credit/metering')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Toggle credit metering on or off for an org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async setCreditMetering(@Param('id', ParseUUIDPipe) id: string, @Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPut(`/v1/admin/organizations/${id}/credit/metering`, body);
    this.events.emit('token_svc.credit_metering.updated', { orgId: id, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Get('orgs/:id/credit/grants')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List credit grants and adjustments for an org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  async listCreditGrants(@Param('id', ParseUUIDPipe) id: string, @Query('limit') limit?: string, @Query('cursor') cursor?: string): Promise<unknown> {
    return this.client.adminGet(`/v1/admin/organizations/${id}/credit/grants`, { limit, cursor });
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

  // ─── Credit rate cards ──────────────────────────────────────────────────────

  @Get('credit/rate-cards')
  @RequirePermissions(PermissionENUM.FLUX_PRICING_VIEW)
  @ApiOperation({ summary: 'List token-to-credit rate cards with optional status/model filters' })
  @ApiQuery({ name: 'status', required: false, type: String })
  @ApiQuery({ name: 'llmSlug', required: false, type: String })
  @ApiQuery({ name: 'modelSlug', required: false, type: String })
  async listCreditRateCards(@Query('status') status?: string, @Query('llmSlug') llmSlug?: string, @Query('modelSlug') modelSlug?: string): Promise<unknown> {
    return this.client.adminGet('/v1/admin/credit/rate-cards', { status, llmSlug, modelSlug });
  }

  @Get('credit/rate-cards/:id')
  @RequirePermissions(PermissionENUM.FLUX_PRICING_VIEW)
  @ApiOperation({ summary: 'Fetch a single token-to-credit rate card' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async getCreditRateCard(@Param('id', ParseUUIDPipe) id: string): Promise<unknown> {
    return this.client.adminGet(`/v1/admin/credit/rate-cards/${id}`);
  }

  @Post('credit/rate-cards')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.FLUX_PRICING_CONFIGURE)
  @ApiOperation({ summary: 'Create a DRAFT token-to-credit rate card' })
  async createCreditRateCard(@Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPost<{ id?: string }>('/v1/admin/credit/rate-cards', body);
    this.events.emit('token_svc.credit_rate_card.created', { rateCardId: row?.id ?? null, actorUserId: user.sub });
    return row;
  }

  @Patch('credit/rate-cards/:id')
  @RequirePermissions(PermissionENUM.FLUX_PRICING_CONFIGURE)
  @ApiOperation({ summary: 'Update a DRAFT token-to-credit rate card' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async updateCreditRateCard(@Param('id', ParseUUIDPipe) id: string, @Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPatch(`/v1/admin/credit/rate-cards/${id}`, body);
    this.events.emit('token_svc.credit_rate_card.updated', { rateCardId: id, actorUserId: user.sub });
    return row;
  }

  @Delete('credit/rate-cards/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.FLUX_PRICING_CONFIGURE)
  @ApiOperation({ summary: 'Delete a DRAFT token-to-credit rate card' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async deleteCreditRateCard(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.client.adminDelete(`/v1/admin/credit/rate-cards/${id}`);
    this.events.emit('token_svc.credit_rate_card.deleted', { rateCardId: id, actorUserId: user.sub });
  }

  @Post('credit/rate-cards/:id/publish')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.FLUX_PRICING_CONFIGURE)
  @ApiOperation({ summary: 'Publish a DRAFT token-to-credit rate card' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async publishCreditRateCard(@Param('id', ParseUUIDPipe) id: string, @Body() body: Record<string, unknown> = {}, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPost(`/v1/admin/credit/rate-cards/${id}/publish`, body);
    this.events.emit('token_svc.credit_rate_card.published', { rateCardId: id, actorUserId: user.sub });
    return row;
  }

  @Post('credit/rate-cards/:id/retire')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.FLUX_PRICING_CONFIGURE)
  @ApiOperation({ summary: 'Retire a PUBLISHED token-to-credit rate card' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async retireCreditRateCard(@Param('id', ParseUUIDPipe) id: string, @Body() body: Record<string, unknown> = {}, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPost(`/v1/admin/credit/rate-cards/${id}/retire`, body);
    this.events.emit('token_svc.credit_rate_card.retired', { rateCardId: id, actorUserId: user.sub });
    return row;
  }

  @Get('credit/rate-cards/:id/margin-readout')
  @RequirePermissions(PermissionENUM.FLUX_PRICING_VIEW)
  @ApiOperation({ summary: 'Compute margin readout for a token-to-credit rate card' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async creditRateCardMarginReadout(@Param('id', ParseUUIDPipe) id: string): Promise<unknown> {
    return this.client.adminGet(`/v1/admin/credit/rate-cards/${id}/margin-readout`);
  }

  // ─── Meters, rate cards, events, fees, caps & cross-org rating ──────────────

  @Get('meters')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List all configured meters' })
  async listMeters(): Promise<unknown> {
    return this.client.adminGet('/v1/admin/meters');
  }

  @Post('meters')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Create a billable meter' })
  async createMeter(@Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPost<{ id?: string }>('/v1/admin/meters', body);
    this.events.emit('token_svc.meter.created', { meterId: row?.id ?? null, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Patch('meters/:id')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Update a meter' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async updateMeter(@Param('id', ParseUUIDPipe) id: string, @Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPatch(`/v1/admin/meters/${id}`, body);
    this.events.emit('token_svc.meter.updated', { meterId: id, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  // Literal `meters/rate-cards/:id/*` routes declared before `:meterId/rate-cards`.

  @Post('meters/rate-cards/:id/publish')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Publish a DRAFT meter rate card' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async publishMeterRateCard(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPost(`/v1/admin/meters/rate-cards/${id}/publish`, {});
    this.events.emit('token_svc.meter_rate_card.published', { rateCardId: id, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Post('meters/rate-cards/:id/retire')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Retire a PUBLISHED meter rate card' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async retireMeterRateCard(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPost(`/v1/admin/meters/rate-cards/${id}/retire`, {});
    this.events.emit('token_svc.meter_rate_card.retired', { rateCardId: id, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Post('meters/rate-cards/:id/simulate')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Simulate rated cost and credits for a meter rate card' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async simulateMeterRateCard(@Param('id', ParseUUIDPipe) id: string, @Body(ObjectBodyPipe) body: Record<string, unknown>): Promise<unknown> {
    return this.client.adminPost(`/v1/admin/meters/rate-cards/${id}/simulate`, body);
  }

  @Get('meters/:meterId/rate-cards')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List rate cards for a meter' })
  @ApiParam({ name: 'meterId', type: String, format: 'uuid' })
  async listMeterRateCards(@Param('meterId', ParseUUIDPipe) meterId: string): Promise<unknown> {
    return this.client.adminGet(`/v1/admin/meters/${meterId}/rate-cards`);
  }

  @Post('meters/:meterId/rate-cards')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Create a DRAFT rate card for a meter' })
  @ApiParam({ name: 'meterId', type: String, format: 'uuid' })
  async createMeterRateCard(@Param('meterId', ParseUUIDPipe) meterId: string, @Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPost<{ id?: string }>(`/v1/admin/meters/${meterId}/rate-cards`, body);
    this.events.emit('token_svc.meter_rate_card.created', { meterId, rateCardId: row?.id ?? null, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Post('meter-events')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Submit a meter usage event on behalf of an org' })
  async recordMeterEvent(@Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPost<{ id?: string }>('/v1/admin/meter-events', body);
    const orgId = typeof body.orgId === 'string' ? body.orgId : null;
    this.events.emit('token_svc.meter_event.recorded', { eventId: row?.id ?? null, orgId, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Post('meter-events/batch')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Submit a batch of meter usage events on behalf of orgs' })
  async recordMeterEventBatch(@Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPost<{ succeededCount?: number; failedCount?: number }>('/v1/admin/meter-events/batch', body);
    this.events.emit('token_svc.meter_event.batch_recorded', { succeededCount: row?.succeededCount ?? 0, failedCount: row?.failedCount ?? 0, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Get('orgs/:id/meter-events')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List submitted meter events for an org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiQuery({ name: 'meterSlug', required: false, type: String })
  @ApiQuery({ name: 'from', required: false, type: String })
  @ApiQuery({ name: 'to', required: false, type: String })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  async listOrgMeterEvents(@Param('id', ParseUUIDPipe) id: string, @Query('meterSlug') meterSlug?: string, @Query('from') from?: string, @Query('to') to?: string, @Query('limit') limit?: string, @Query('cursor') cursor?: string): Promise<unknown> {
    return this.client.adminGet(`/v1/admin/organizations/${id}/meter-events`, { meterSlug, from, to, limit, cursor });
  }

  @Post('orgs/:id/meter-events/:eventId/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Void a submitted meter event' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiParam({ name: 'eventId', type: String, format: 'uuid' })
  async voidOrgMeterEvent(@Param('id', ParseUUIDPipe) id: string, @Param('eventId', ParseUUIDPipe) eventId: string, @Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPost(`/v1/admin/organizations/${id}/meter-events/${eventId}/void`, body);
    this.events.emit('token_svc.meter_event.voided', { orgId: id, eventId, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Get('orgs/:id/rating-summary')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Canonical rated billing summary for an org and period' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiQuery({ name: 'from', required: true, type: String })
  @ApiQuery({ name: 'to', required: true, type: String })
  async orgRatingSummary(@Param('id', ParseUUIDPipe) id: string, @Query('from') from: string, @Query('to') to: string): Promise<unknown> {
    assertIsoDate(from, 'from');
    assertIsoDate(to, 'to');
    return this.client.adminGet(`/v1/admin/organizations/${id}/rating-summary`, { from, to });
  }

  @Get('orgs/:id/meter-usage/breakdown')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Time-bucketed meter usage breakdown for an org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiQuery({ name: 'meterSlug', required: true, type: String })
  @ApiQuery({ name: 'from', required: true, type: String })
  @ApiQuery({ name: 'to', required: true, type: String })
  @ApiQuery({ name: 'granularity', required: false, type: String })
  @ApiQuery({ name: 'groupBy', required: false, type: String })
  async orgMeterBreakdown(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('meterSlug') meterSlug: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('granularity') granularity?: string,
    @Query('groupBy') groupBy?: string,
  ): Promise<unknown> {
    assertIsoDate(from, 'from');
    assertIsoDate(to, 'to');
    return this.client.adminGet(`/v1/admin/organizations/${id}/meter-usage/breakdown`, { meterSlug, from, to, granularity, groupBy });
  }

  @Get('orgs/:id/fee-schedules')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List base and flat fee schedules for an org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async listOrgFeeSchedules(@Param('id', ParseUUIDPipe) id: string): Promise<unknown> {
    return this.client.adminGet(`/v1/admin/organizations/${id}/fee-schedules`);
  }

  @Post('orgs/:id/fee-schedules')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Create a fee schedule for an org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async createOrgFeeSchedule(@Param('id', ParseUUIDPipe) id: string, @Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPost<{ id?: string }>(`/v1/admin/organizations/${id}/fee-schedules`, body);
    this.events.emit('token_svc.fee_schedule.created', { orgId: id, feeId: row?.id ?? null, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Patch('orgs/:id/fee-schedules/:feeId')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Update a fee schedule for an org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiParam({ name: 'feeId', type: String, format: 'uuid' })
  async updateOrgFeeSchedule(@Param('id', ParseUUIDPipe) id: string, @Param('feeId', ParseUUIDPipe) feeId: string, @Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPatch(`/v1/admin/organizations/${id}/fee-schedules/${feeId}`, body);
    this.events.emit('token_svc.fee_schedule.updated', { orgId: id, feeId, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Delete('orgs/:id/fee-schedules/:feeId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Delete a fee schedule for an org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiParam({ name: 'feeId', type: String, format: 'uuid' })
  async deleteOrgFeeSchedule(@Param('id', ParseUUIDPipe) id: string, @Param('feeId', ParseUUIDPipe) feeId: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.client.adminDelete(`/v1/admin/organizations/${id}/fee-schedules/${feeId}`);
    this.events.emit('token_svc.fee_schedule.deleted', { orgId: id, feeId, ...auditActorFields(auditActorOf(user)) });
  }

  @Get('orgs/:id/meter-caps')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List meter caps for an org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async listOrgMeterCaps(@Param('id', ParseUUIDPipe) id: string): Promise<unknown> {
    return this.client.adminGet(`/v1/admin/organizations/${id}/meter-caps`);
  }

  @Post('orgs/:id/meter-caps')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Create a meter cap for an org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async createOrgMeterCap(@Param('id', ParseUUIDPipe) id: string, @Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPost<{ id?: string }>(`/v1/admin/organizations/${id}/meter-caps`, body);
    this.events.emit('token_svc.meter_cap.created', { orgId: id, capId: row?.id ?? null, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Patch('orgs/:id/meter-caps/:capId')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Update a meter cap for an org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiParam({ name: 'capId', type: String, format: 'uuid' })
  async updateOrgMeterCap(@Param('id', ParseUUIDPipe) id: string, @Param('capId', ParseUUIDPipe) capId: string, @Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPatch(`/v1/admin/organizations/${id}/meter-caps/${capId}`, body);
    this.events.emit('token_svc.meter_cap.updated', { orgId: id, capId, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Delete('orgs/:id/meter-caps/:capId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Delete a meter cap for an org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiParam({ name: 'capId', type: String, format: 'uuid' })
  async deleteOrgMeterCap(@Param('id', ParseUUIDPipe) id: string, @Param('capId', ParseUUIDPipe) capId: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.client.adminDelete(`/v1/admin/organizations/${id}/meter-caps/${capId}`);
    this.events.emit('token_svc.meter_cap.deleted', { orgId: id, capId, ...auditActorFields(auditActorOf(user)) });
  }

  @Get('rating/cross-org-summary')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Cross-org rated revenue summary for a period' })
  @ApiQuery({ name: 'from', required: true, type: String })
  @ApiQuery({ name: 'to', required: true, type: String })
  @ApiQuery({ name: 'onlyActive', required: false, type: String })
  async crossOrgRatingSummary(@Query('from') from: string, @Query('to') to: string, @Query('onlyActive') onlyActive?: string): Promise<unknown> {
    assertIsoDate(from, 'from');
    assertIsoDate(to, 'to');
    return this.client.adminGet('/v1/admin/rating/cross-org-summary', { from, to, onlyActive });
  }

  // ─── Plans & org entitlements ───────────────────────────────────────────────

  @Get('plans')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List reusable billing plans and entitlement templates' })
  async listPlans(): Promise<unknown> {
    return this.client.adminGet('/v1/admin/plans');
  }

  @Get('plans/:id')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Get a single plan by id' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async getPlan(@Param('id', ParseUUIDPipe) id: string): Promise<unknown> {
    return this.client.adminGet(`/v1/admin/plans/${id}`);
  }

  @Post('plans')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Create a reusable plan' })
  async createPlan(@Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPost<{ id?: string }>('/v1/admin/plans', body);
    this.events.emit('token_svc.plan.created', { planId: row?.id ?? null, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Patch('plans/:id')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Update a reusable plan' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async updatePlan(@Param('id', ParseUUIDPipe) id: string, @Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPatch(`/v1/admin/plans/${id}`, body);
    this.events.emit('token_svc.plan.updated', { planId: id, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Delete('plans/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Delete a plan' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async deletePlan(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.client.adminDelete(`/v1/admin/plans/${id}`);
    this.events.emit('token_svc.plan.deleted', { planId: id, ...auditActorFields(auditActorOf(user)) });
  }

  @Get('orgs/:id/plan')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Get the active plan assignment for an org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async getOrgPlan(@Param('id', ParseUUIDPipe) id: string): Promise<unknown> {
    return this.client.adminGet(`/v1/admin/organizations/${id}/plan`);
  }

  @Put('orgs/:id/plan')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Assign or switch a plan for an org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async assignOrgPlan(@Param('id', ParseUUIDPipe) id: string, @Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPut(`/v1/admin/organizations/${id}/plan`, body);
    this.events.emit('token_svc.org_plan.assigned', { orgId: id, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Delete('orgs/:id/plan')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Unassign the active plan from an org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async unassignOrgPlan(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.client.adminDelete(`/v1/admin/organizations/${id}/plan`);
    this.events.emit('token_svc.org_plan.unassigned', { orgId: id, ...auditActorFields(auditActorOf(user)) });
  }

  @Get('orgs/:id/entitlements')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Resolve merged plan entitlements, meter caps, and credit verdict for an org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async getOrgEntitlements(@Param('id', ParseUUIDPipe) id: string): Promise<unknown> {
    return this.client.adminGet(`/v1/admin/organizations/${id}/entitlements`);
  }

  // ─── Discounts catalog & org discount assignments ───────────────────────────

  @Get('discounts')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List reusable discount templates' })
  @ApiQuery({ name: 'isActive', required: false, type: String })
  async listDiscounts(@Query('isActive') isActive?: string): Promise<unknown> {
    return this.client.adminGet('/v1/admin/discounts', isActive !== undefined ? { isActive } : undefined);
  }

  @Get('discounts/:id')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Get a discount template by id' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async getDiscount(@Param('id', ParseUUIDPipe) id: string): Promise<unknown> {
    return this.client.adminGet(`/v1/admin/discounts/${id}`);
  }

  @Post('discounts')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Create a reusable discount template' })
  async createDiscount(@Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPost<{ id?: string }>('/v1/admin/discounts', body);
    this.events.emit('token_svc.discount.created', { discountId: row?.id ?? null, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Patch('discounts/:id')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Update a reusable discount template' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async updateDiscount(@Param('id', ParseUUIDPipe) id: string, @Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPatch(`/v1/admin/discounts/${id}`, body);
    this.events.emit('token_svc.discount.updated', { discountId: id, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Delete('discounts/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Delete a discount template' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async deleteDiscount(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.client.adminDelete(`/v1/admin/discounts/${id}`);
    this.events.emit('token_svc.discount.deleted', { discountId: id, ...auditActorFields(auditActorOf(user)) });
  }

  @Get('orgs/:id/discounts')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List discounts assigned to an org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiQuery({ name: 'status', required: false, type: String })
  async listOrgDiscounts(@Param('id', ParseUUIDPipe) id: string, @Query('status') status?: string): Promise<unknown> {
    return this.client.adminGet(`/v1/admin/organizations/${id}/discounts`, status ? { status } : undefined);
  }

  @Post('orgs/:id/discounts')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Assign a discount template or bespoke discount to an org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async assignOrgDiscount(@Param('id', ParseUUIDPipe) id: string, @Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPost<{ id?: string }>(`/v1/admin/organizations/${id}/discounts`, body);
    this.events.emit('token_svc.org_discount.assigned', { orgId: id, discountId: row?.id ?? null, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Patch('orgs/:id/discounts/:discountId')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Pause, resume, or update an org-assigned discount' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiParam({ name: 'discountId', type: String, format: 'uuid' })
  async updateOrgDiscount(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('discountId', ParseUUIDPipe) discountId: string,
    @Body(ObjectBodyPipe) body: Record<string, unknown>,
    @CurrentUser() user: RequestUser,
  ): Promise<unknown> {
    const row = await this.client.adminPatch(`/v1/admin/organizations/${id}/discounts/${discountId}`, body);
    this.events.emit('token_svc.org_discount.updated', { orgId: id, discountId, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Post('orgs/:id/discounts/:discountId/revoke')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Revoke an org-assigned discount' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiParam({ name: 'discountId', type: String, format: 'uuid' })
  async revokeOrgDiscount(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('discountId', ParseUUIDPipe) discountId: string,
    @Body(ObjectBodyPipe) body: Record<string, unknown>,
    @CurrentUser() user: RequestUser,
  ): Promise<unknown> {
    const row = await this.client.adminPost(`/v1/admin/organizations/${id}/discounts/${discountId}/revoke`, body);
    this.events.emit('token_svc.org_discount.revoked', { orgId: id, discountId, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Post('orgs/:id/discounts/preview')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Preview gross-to-net rating summary with candidate discounts' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async previewOrgDiscounts(@Param('id', ParseUUIDPipe) id: string, @Body(ObjectBodyPipe) body: Record<string, unknown>): Promise<unknown> {
    return this.client.adminPost(`/v1/admin/organizations/${id}/discounts/preview`, body);
  }

  @Get('orgs/:id/discount-applications')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List historical immutable discount application rows for an org' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async listOrgDiscountApplications(@Param('id', ParseUUIDPipe) id: string): Promise<unknown> {
    return this.client.adminGet(`/v1/admin/organizations/${id}/discount-applications`);
  }

  // ─── Feature definitions catalog ────────────────────────────────────────────

  @Get('features')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List configured feature definitions' })
  async listFeatures(): Promise<unknown> {
    return this.client.adminGet('/v1/admin/features');
  }

  @Get('features/:id')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Get a single feature definition by id' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async getFeature(@Param('id', ParseUUIDPipe) id: string): Promise<unknown> {
    return this.client.adminGet(`/v1/admin/features/${id}`);
  }

  @Post('features')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Create a reusable feature definition' })
  async createFeature(@Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPost<{ id?: string }>('/v1/admin/features', body);
    this.events.emit('token_svc.feature.created', { featureId: row?.id ?? null, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Patch('features/:id')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Update a feature definition' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async updateFeature(@Param('id', ParseUUIDPipe) id: string, @Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPatch(`/v1/admin/features/${id}`, body);
    this.events.emit('token_svc.feature.updated', { featureId: id, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Delete('features/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Delete a feature definition' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async deleteFeature(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.client.adminDelete(`/v1/admin/features/${id}`);
    this.events.emit('token_svc.feature.deleted', { featureId: id, ...auditActorFields(auditActorOf(user)) });
  }

  // ─── Billing targets & submissions ──────────────────────────────────────────

  @Get('billing-targets')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List billing submission targets' })
  @ApiQuery({ name: 'orgId', required: false, format: 'uuid' })
  async listBillingTargets(@Query('orgId', new ParseUUIDPipe({ optional: true })) orgId?: string): Promise<unknown> {
    return this.client.adminGet('/v1/admin/billing-targets', { orgId });
  }

  @Get('billing-targets/:id')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Get a billing target by id' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async getBillingTarget(@Param('id', ParseUUIDPipe) id: string): Promise<unknown> {
    return this.client.adminGet(`/v1/admin/billing-targets/${id}`);
  }

  @Post('billing-targets')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Create a billing submission target' })
  async createBillingTarget(@Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const cfg = body.config;
    if (cfg && typeof cfg === 'object' && (cfg as Record<string, unknown>).type === 'HTTP_MAPPED') {
      const targetUrl = (cfg as Record<string, unknown>).url;
      if (typeof targetUrl === 'string' && !isPublicUrlLiteral(targetUrl, ['https'])) {
        throw new BadRequestException('billing target HTTP_MAPPED config.url must be a public https URL');
      }
    }
    const row = await this.client.adminPost<{ id?: string }>('/v1/admin/billing-targets', body);
    const orgId = typeof body.orgId === 'string' ? body.orgId : null;
    this.events.emit('token_svc.billing_target.created', { targetId: row?.id ?? null, orgId, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Patch('billing-targets/:id')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Update a billing target' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async updateBillingTarget(@Param('id', ParseUUIDPipe) id: string, @Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const cfg = body.config;
    if (cfg && typeof cfg === 'object' && (cfg as Record<string, unknown>).type === 'HTTP_MAPPED') {
      const targetUrl = (cfg as Record<string, unknown>).url;
      if (typeof targetUrl === 'string' && !isPublicUrlLiteral(targetUrl, ['https'])) {
        throw new BadRequestException('billing target HTTP_MAPPED config.url must be a public https URL');
      }
    }
    const row = await this.client.adminPatch(`/v1/admin/billing-targets/${id}`, body);
    this.events.emit('token_svc.billing_target.updated', { targetId: id, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Delete('billing-targets/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Delete a billing target' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async deleteBillingTarget(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.client.adminDelete(`/v1/admin/billing-targets/${id}`);
    this.events.emit('token_svc.billing_target.deleted', { targetId: id, ...auditActorFields(auditActorOf(user)) });
  }

  @Post('billing-targets/:id/preview')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Dry-run preview rendered CSV, mapped JSON, or Stripe requests for a target' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async previewBillingTarget(@Param('id', ParseUUIDPipe) id: string, @Body(ObjectBodyPipe) body: Record<string, unknown>): Promise<unknown> {
    return this.client.adminPost(`/v1/admin/billing-targets/${id}/preview`, body);
  }

  @Post('billing-targets/:id/submit')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Submit rated period summary to a billing target' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async submitBillingTarget(@Param('id', ParseUUIDPipe) id: string, @Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPost<{ id?: string }>(`/v1/admin/billing-targets/${id}/submit`, body);
    const orgId = typeof body.orgId === 'string' ? body.orgId : null;
    this.events.emit('token_svc.billing_target.submitted', { targetId: id, submissionId: row?.id ?? null, orgId, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Get('billing-submissions')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'List billing submission history' })
  @ApiQuery({ name: 'targetId', required: false, format: 'uuid' })
  @ApiQuery({ name: 'orgId', required: false, format: 'uuid' })
  @ApiQuery({ name: 'status', required: false, type: String })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  async listBillingSubmissions(
    @Query('targetId', new ParseUUIDPipe({ optional: true })) targetId?: string,
    @Query('orgId', new ParseUUIDPipe({ optional: true })) orgId?: string,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ): Promise<unknown> {
    return this.client.adminGet('/v1/admin/billing-submissions', { targetId, orgId, status, limit, cursor });
  }

  @Get('billing-submissions/:id/csv')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Stream rendered CSV output for a billing submission' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async billingSubmissionCsv(@Param('id', ParseUUIDPipe) id: string, @Res() res: Response): Promise<void> {
    const upstream = await this.client.adminStream(`/v1/admin/billing-submissions/${id}/csv`);
    const contentType = (upstream.headers['content-type'] as string | undefined) ?? 'text/csv; charset=utf-8';
    const disposition = (upstream.headers['content-disposition'] as string | undefined) ?? `attachment; filename="billing-submission-${id}.csv"`;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', disposition);

    upstream.data.on('error', (err: Error) => {
      this.logger.warn(`billingSubmissionCsv upstream stream error submissionId=${id}: ${err.message}`);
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
    if (res.destroyed) {
      upstream.data.destroy();
      return;
    }

    upstream.data.pipe(res);
  }

  @Post('billing-submissions/:id/replay')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Replay a previous or failed billing submission' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async replayBillingSubmission(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPost(`/v1/admin/billing-submissions/${id}/replay`, {});
    this.events.emit('token_svc.billing_submission.replayed', { submissionId: id, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  // ─── AI Copilot ─────────────────────────────────────────────────────────────

  @Get('ai/settings')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Read current BYOK AI configuration metadata' })
  async getAiSettings(): Promise<unknown> {
    return this.client.adminGet('/v1/admin/ai/settings');
  }

  @Put('ai/settings')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Update BYOK AI provider/model/key/baseUrl settings' })
  async updateAiSettings(@Body(ObjectBodyPipe) body: Record<string, unknown>, @CurrentUser() user: RequestUser): Promise<unknown> {
    if (typeof body.baseUrl === 'string' && body.baseUrl.trim() !== '' && !isPublicUrlLiteral(body.baseUrl.trim(), ['http', 'https'])) {
      throw new BadRequestException('AI settings baseUrl must be a public http(s) URL');
    }
    const row = await this.client.adminPut('/v1/admin/ai/settings', body);
    this.events.emit('token_svc.ai_settings.updated', { ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Post('ai/chat')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Stream an admin AI copilot conversation' })
  async aiChat(@Body(ObjectBodyPipe) body: Record<string, unknown>, @Res() res: Response): Promise<void> {
    const abortCtrl = new AbortController();
    let upstream: Awaited<ReturnType<TokenSvcClientService['adminPostStream']>> | undefined;
    const onClose = (): void => {
      if (!res.writableEnded) abortCtrl.abort();
      upstream?.data.destroy();
    };
    const cleanup = (): void => {
      res.removeListener('close', onClose);
      res.removeListener('finish', cleanup);
    };
    res.on('close', onClose);
    res.once('finish', cleanup);
    if (res.destroyed) {
      cleanup();
      return;
    }

    try {
      upstream = await this.client.adminPostStream('/v1/admin/ai/chat', body, abortCtrl.signal);
    } catch (err) {
      cleanup();
      throw err;
    }

    for (const headerName of ['content-type', 'x-vercel-ai-ui-message-stream', 'cache-control', 'x-accel-buffering'] as const) {
      const val: unknown = upstream.headers[headerName];
      if (typeof val === 'string') res.setHeader(headerName, val);
    }
    res.flushHeaders();

    upstream.data.on('error', (err: Error) => {
      this.logger.warn(`aiChat upstream stream error: ${err.message}`);
      cleanup();
      res.destroy();
      upstream?.data.destroy();
    });
    upstream.data.once('end', cleanup);
    if (res.destroyed) {
      cleanup();
      upstream.data.destroy();
      return;
    }

    upstream.data.pipe(res);
  }

  @Get('ai/proposals/:id')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Inspect a pending AI write-action proposal' })
  @ApiParam({ name: 'id', type: String })
  async getAiProposal(@Param('id') id: string): Promise<unknown> {
    return this.client.adminGet(`/v1/admin/ai/proposals/${pathSegment('id', id)}`);
  }

  @Post('ai/proposals/:id/confirm')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Confirm and execute a pending AI write-action proposal' })
  @ApiParam({ name: 'id', type: String })
  async confirmAiProposal(@Param('id') id: string, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminPost(`/v1/admin/ai/proposals/${pathSegment('id', id)}/confirm`, {});
    this.events.emit('token_svc.ai_proposal.confirmed', { proposalId: id, ...auditActorFields(auditActorOf(user)) });
    return row;
  }

  @Delete('ai/proposals/:id')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({ summary: 'Cancel a pending AI write-action proposal' })
  @ApiParam({ name: 'id', type: String })
  async cancelAiProposal(@Param('id') id: string, @CurrentUser() user: RequestUser): Promise<unknown> {
    const row = await this.client.adminDelete(`/v1/admin/ai/proposals/${pathSegment('id', id)}`);
    this.events.emit('token_svc.ai_proposal.cancelled', { proposalId: id, ...auditActorFields(auditActorOf(user)) });
    return row;
  }
}
