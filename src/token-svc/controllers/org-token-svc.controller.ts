import { BadRequestException, Body, Controller, ForbiddenException, Get, Headers, HttpCode, Logger, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiForbiddenResponse, ApiHeader, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { IsUrl, MaxLength } from 'class-validator';
import type { Response } from 'express';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { DailyUsageRollupResponseDTO } from '@kineticflux/shared-dto/cost/usageRollup.dto';
import { UsageBreakdownResponseDTO } from '@kineticflux/shared-dto/cost/usageBreakdown.dto';
import { TopFlowsResponseDTO } from '@kineticflux/shared-dto/cost/topFlows.dto';
import { UsageBreakdownDimensionENUM } from '@kineticflux/shared-dto/enums/usageBreakdownDimension.enum';
import { CreditVerdictDTO } from '../dto/creditCheck.dto.js';
import { CreditPolicyDTO, UpdateCreditPolicyDTO } from '../dto/creditPolicy.dto.js';
import { CreditEstimateDTO, CreditEstimateRequestDTO } from '../dto/creditEstimate.dto.js';
import { CreditRateCardDTO } from '@kineticflux/shared-dto/credit/creditRateCard.dto';
import type { SubscriptionDTO } from '@kineticflux/shared-dto/billing/subscription.dto';
import type { InvoiceListDTO } from '@kineticflux/shared-dto/billing/invoiceSummary.dto';
import type { CheckoutSessionDTO } from '@kineticflux/shared-dto/billing/checkoutSession.dto';
import type { PortalSessionDTO } from '@kineticflux/shared-dto/billing/portalSession.dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { type ActingPerson, ActingUser, CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TokenSvcClientService } from '../services/token-svc-client.service.js';
import { OrgKeyResolverService } from '../services/org-key-resolver.service.js';
import { TokenSvcProvisioningService } from '../services/token-svc-provisioning.service.js';
import { TopFlowsEnrichmentService, TokenSvcTopFlowsResponse } from '../services/topFlowsEnrichment.service.js';
import { auditActorFields, auditActorOf } from '../../auth/helpers/auditActor.js';
import { CreditEstimateService } from '../services/credit-estimate.service.js';

/**
 * Flux D Task 9 — billing-terms fields on UpdateCreditPolicyDTO that are
 * PLATFORM_ADMIN-only via this org-scoped proxy (thresholdPercents is the one
 * field an ORG_BUDGET_MANAGE caller may set). token-svc's UpdateCreditPolicyDTO
 * accepts the full shape unconditionally — its doc comment says the split is
 * enforced by svc's proxy layer, which is this constant + the check below.
 */
const PLATFORM_ONLY_CREDIT_POLICY_FIELDS = ['billingMode', 'billingPeriod', 'allotmentCredits', 'overageCapCredits', 'rolloverPercent', 'negotiatedOverageRateMicroCents'] as const satisfies ReadonlyArray<keyof UpdateCreditPolicyDTO>;

/** Friendly alias map: web sends short tokens (e.g. 'flow') that map to the ENUM token-svc expects.
 * NOTE: ParseEnumPipe is intentionally NOT used on the `by` query param because the web client
 * sends alias values ('flow') that are not in UsageBreakdownDimensionENUM. BY_ALIAS is applied
 * first, then the result is validated against the enum — keeping alias support while still
 * rejecting truly-invalid values. */
const BY_ALIAS: Record<string, UsageBreakdownDimensionENUM> = {
  flow: UsageBreakdownDimensionENUM.FLOW_RUN_ID,
};

const VALID_BY_VALUES = new Set<string>(Object.values(UsageBreakdownDimensionENUM));

/**
 * Accepts EITHER a date-only `YYYY-MM-DD` OR a fully-qualified ISO-8601 datetime
 * (`YYYY-MM-DDTHH:MM[:SS[.sss]](Z|±HH:MM)`). The downstream token-svc validates
 * via `new Date()` and explicitly REQUIRES fully-qualified ISO-8601 (with Z or
 * offset) to avoid V8-local-vs-Postgres-UTC skew — see admin-usage.controller
 * `validateDateRange`. The token-svc-ui `OrgUsageHistory` embed therefore sends
 * `toISOString()` datetimes; this proxy used to reject them with a hard 400 on
 * every `/settings/usage/raw` mount (ADMIN-EMBED-1). Date-only callers
 * (rollups/breakdown/top-flows) keep working — the datetime form is additive.
 */
const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,3})?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d))?$/;

function assertIsoDate(value: string, paramName: string): void {
  if (!ISO_DATE_RE.test(value)) {
    throw new BadRequestException(`${paramName} must be an ISO-8601 date (YYYY-MM-DD) or datetime`);
  }
}

/**
 * Mirrors token-svc AdminOrganizationsController.validateDateRange (from strictly
 * before to) — fail fast in svc rather than round-tripping a guaranteed 400 from
 * the producer. Message format matches the producer's for consistency.
 */
function assertDateOrder(from: string, to: string): void {
  if (new Date(from).getTime() >= new Date(to).getTime()) {
    throw new BadRequestException(`from must be before to (got from='${from}', to='${to}')`);
  }
}

/**
 * Flux Credit Core Workstream C, Task 7 — request bodies for the checkout /
 * portal session mints. No shared-dto request DTO exists for these (only the
 * response shapes are shared); token-svc's own class-validator DTOs
 * (`CreateCheckoutSessionDto`/`CreatePortalSessionDto`) do the real URL
 * validation on the receiving end — this proxy forwards the body unmodified.
 */
export class CheckoutSessionRequestDto {
  @IsUrl({ require_tld: false, protocols: ['http', 'https'], require_protocol: true })
  @MaxLength(2048)
  successUrl!: string;

  @IsUrl({ require_tld: false, protocols: ['http', 'https'], require_protocol: true })
  @MaxLength(2048)
  cancelUrl!: string;
}

export class PortalSessionRequestDto {
  @IsUrl({ require_tld: false, protocols: ['http', 'https'], require_protocol: true })
  @MaxLength(2048)
  returnUrl!: string;
}

/**
 * Loose validation for the optional client-supplied Idempotency-Key header on
 * the two checkout-minting routes (top-up/subscribe). Threads end-to-end so a
 * double-click or client retry mints exactly one Stripe Checkout Session
 * instead of two (T5 finding, folded into T6/T7 as a controller requirement).
 */
function assertIdempotencyKey(value: string): void {
  if (value.length === 0 || value.length > 255) {
    throw new BadRequestException('Idempotency-Key header must be a non-empty string of at most 255 characters');
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new BadRequestException('Idempotency-Key header must not contain control characters');
    }
  }
}

function isMissingUpstreamRoute(err: unknown): boolean {
  if (!(err instanceof NotFoundException)) return false;
  const res = err.getResponse();
  if (res === null || typeof res !== 'object' || Array.isArray(res)) return false;
  const body = res as Record<string, unknown>;
  if (body.upstreamStatus !== 404) return false;
  if (typeof body.code === 'string' && body.code.length > 0) return false;
  return typeof body.message === 'string' && /^Cannot (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/i.test(body.message);
}

async function withBillingRouteGuard<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (isMissingUpstreamRoute(err)) {
      throw new NotFoundException({
        code: 'BILLING_NOT_CONFIGURED',
        message: 'Billing service route is not configured',
        upstreamStatus: 404,
      });
    }
    throw err;
  }
}

/**
 * Org-self proxy routes — gated by per-org membership scoped via :orgId.
 * Routes added by Plan 3 batch B.
 */
@ApiTags('Token-svc — Org')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT cookie.' })
@ApiForbiddenResponse({ description: 'Caller is not a member of :orgId, or :orgId is unknown to token-svc.' })
@Controller('organizations/:orgId/token-svc')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class OrgTokenSvcController {
  private readonly log = new Logger(OrgTokenSvcController.name);

  constructor(
    protected readonly client: TokenSvcClientService,
    protected readonly resolver: OrgKeyResolverService,
    protected readonly provisioning: TokenSvcProvisioningService,
    protected readonly enrichment: TopFlowsEnrichmentService,
    protected readonly events: KFEventEmitterV2,
    protected readonly creditEstimate: CreditEstimateService,
  ) {}

  private async assertOrgKnown(orgId: string): Promise<void> {
    this.client.assertEnabled();
    if (await this.resolver.verifyOrgKnown(orgId)) return;

    // Org is unknown to token-svc. The on-create provisioning is fire-and-forget,
    // so it can be lost when token-svc is down or env is missing at create time.
    // Self-heal by re-running provisioning, then re-check.
    this.log.warn(`assertOrgKnown: org=${orgId} not in token-svc; attempting lazy provision`);
    const result = await this.provisioning.provisionByOrgId(orgId);
    if (result === 'org_not_found' || !(await this.resolver.verifyOrgKnown(orgId))) {
      throw new ForbiddenException({ code: 'ORG_NOT_IN_TOKEN_SVC' }, 'Org is not registered with token-svc');
    }
  }

  @Get('usage')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'Paginated usage events for the calling org' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiQuery({ name: 'from', required: false, type: String })
  @ApiQuery({ name: 'to', required: false, type: String })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  async usage(@Param('orgId', ParseUUIDPipe) orgId: string, @Query('from') from?: string, @Query('to') to?: string, @Query('cursor') cursor?: string): Promise<unknown> {
    // SEV-L: validate ISO dates when provided — same as sibling rollups/breakdown/top-flows.
    if (from) assertIsoDate(from, 'from');
    if (to) assertIsoDate(to, 'to');
    await this.assertOrgKnown(orgId);
    // SEC-B-04 (security review, Flux B Task 21): this org-facing proxy ALWAYS
    // requests KF-tier identity masking — the raw modelId otherwise lets any
    // FLOW_READ org member reconstruct served identity via the public catalog
    // (modelId → slug → provider). Same enforcement point as breakdown/usage.csv.
    return this.client.adminGet(`/v1/admin/organizations/${orgId}/usage`, { from, to, cursor, maskTierServed: true });
  }

  /**
   * Org-scoped streaming CSV export — proxies token-svc's
   * `GET /v1/admin/organizations/:id/usage.csv`. Unlike the paginated JSON
   * `usage` route above, `from`/`to` are BOTH required (no unranged
   * full-history stream). Contract: meta/todo_and_plans/2026-07-02-usage-csv-export-spec.md.
   */
  @Get('usage.csv')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'Stream raw usage events for the org as CSV' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiQuery({ name: 'from', required: true, type: String, description: 'ISO-8601 lower bound (inclusive)' })
  @ApiQuery({ name: 'to', required: true, type: String, description: 'ISO-8601 upper bound (exclusive)' })
  @ApiResponse({ status: 200, description: 'CSV stream (text/csv; charset=utf-8).' })
  @ApiResponse({ status: 400, description: 'Missing, malformed, or inverted from/to.' })
  async usageCsv(@Param('orgId', ParseUUIDPipe) orgId: string, @Query('from') from: string, @Query('to') to: string, @Res() res: Response): Promise<void> {
    assertIsoDate(from, 'from');
    assertIsoDate(to, 'to');
    assertDateOrder(from, to);
    await this.assertOrgKnown(orgId);

    // SEC-B-01c (security review, Flux B Task 21): this org-facing proxy ALWAYS
    // requests KF-tier identity masking — the org's own TIER_MODEL_DISCLOSE-gated
    // served-models endpoint is the only sanctioned reveal path, regardless of the
    // org's model-disclosure toggle. Never omit this on this route.
    const upstream = await this.client.adminStream(`/v1/admin/organizations/${orgId}/usage.csv`, { from, to, maskTierServed: true });
    const contentType = (upstream.headers['content-type'] as string | undefined) ?? 'text/csv; charset=utf-8';
    const disposition = (upstream.headers['content-disposition'] as string | undefined) ?? `attachment; filename="usage-${orgId}-${from}-${to}.csv"`;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', disposition);

    // Same discipline as AdminTokenSvcController.exportCsv(): destroy both streams on
    // upstream error (502 if headers not yet sent — retracting the CSV headers first,
    // which are still buffered while nothing has been flushed, so the browser does not
    // save the error text as a .csv), and destroy the upstream Readable on client
    // disconnect so its socket is released rather than draining to /dev/null.
    upstream.data.on('error', (err: Error) => {
      this.log.warn(`usageCsv upstream stream error orgId=${orgId}: ${err.message}`);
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

    upstream.data.pipe(res);
  }

  @Get('usage/rollups')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'Daily usage rollups for the org' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiQuery({ name: 'from', required: true, type: String, description: 'ISO date YYYY-MM-DD' })
  @ApiQuery({ name: 'to', required: true, type: String, description: 'ISO date YYYY-MM-DD' })
  async getRollups(@Param('orgId', ParseUUIDPipe) orgId: string, @Query('from') from: string, @Query('to') to: string): Promise<DailyUsageRollupResponseDTO> {
    assertIsoDate(from, 'from');
    assertIsoDate(to, 'to');
    await this.assertOrgKnown(orgId);
    // Pass from/to as params so axios handles encoding — avoids URL-string injection.
    return this.client.adminGet<DailyUsageRollupResponseDTO>(`/v1/admin/usage/${orgId}/rollups`, { from, to });
  }

  @Get('usage/breakdown')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'Cost breakdown by vendor / model / flow' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiQuery({ name: 'from', required: true, type: String, description: 'ISO date YYYY-MM-DD' })
  @ApiQuery({ name: 'to', required: true, type: String, description: 'ISO date YYYY-MM-DD' })
  @ApiQuery({ name: 'by', required: true, description: 'UsageBreakdownDimension or alias (e.g. "flow")' })
  async getBreakdown(@Param('orgId', ParseUUIDPipe) orgId: string, @Query('from') from: string, @Query('to') to: string, @Query('by') by: string): Promise<UsageBreakdownResponseDTO> {
    assertIsoDate(from, 'from');
    assertIsoDate(to, 'to');
    // Apply alias first (e.g. 'flow' → 'flow_run_id'), then validate against the enum.
    // ParseEnumPipe is intentionally NOT used — the web client sends alias values ('flow')
    // not present in UsageBreakdownDimensionENUM; ParseEnumPipe would 400 before the handler.
    const mappedBy = Object.hasOwn(BY_ALIAS, by) ? BY_ALIAS[by] : by;
    if (!VALID_BY_VALUES.has(mappedBy)) {
      throw new BadRequestException(`"by" must be one of: ${[...Object.keys(BY_ALIAS), ...VALID_BY_VALUES].join(', ')}`);
    }
    await this.assertOrgKnown(orgId);
    // SEC-B-01c (security review, Flux B Task 21): this org-facing proxy ALWAYS
    // requests KF-tier identity masking — the org's own TIER_MODEL_DISCLOSE-gated
    // served-models endpoint is the only sanctioned reveal path, regardless of the
    // org's model-disclosure toggle. Never omit this on this route.
    return this.client.adminGet<UsageBreakdownResponseDTO>(`/v1/admin/usage/${orgId}/breakdown`, { from, to, by: mappedBy, maskTierServed: true });
  }

  @Get('usage/top-flows')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'Top-N flows by spend, enriched with flow names' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiQuery({ name: 'from', required: true, type: String, description: 'ISO date YYYY-MM-DD' })
  @ApiQuery({ name: 'to', required: true, type: String, description: 'ISO date YYYY-MM-DD' })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  async getTopFlows(@Param('orgId', ParseUUIDPipe) orgId: string, @Query('from') from: string, @Query('to') to: string, @Query('limit') limit?: string): Promise<TopFlowsResponseDTO> {
    assertIsoDate(from, 'from');
    assertIsoDate(to, 'to');
    await this.assertOrgKnown(orgId);
    const topN = Math.max(1, Math.min(50, Number(limit) || 5));
    const raw = await withBillingRouteGuard(() => this.client.adminGet<TokenSvcTopFlowsResponse>(`/v1/admin/usage/${orgId}/top-flows`, { from, to, limit: topN }));
    return this.enrichment.enrich(orgId, raw);
  }

  // ─── Task 17b: credit balance + public rate card ────────────────────────────

  @Get('credit/balance')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'Org credit verdict for the current billing period (grants, period-scoped spend, canProceed)' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: CreditVerdictDTO })
  async creditBalance(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<CreditVerdictDTO> {
    await this.assertOrgKnown(orgId);
    return this.client.adminGet<CreditVerdictDTO>(`/v1/organizations/${orgId}/credit/balance`);
  }

  // ─── Task 9: credit policy read + RBAC-split write ──────────────────────────

  @Get('credit/policy')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'Effective credit policy for the org (billing terms + notification thresholds)' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: CreditPolicyDTO })
  async creditPolicy(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<CreditPolicyDTO> {
    await this.assertOrgKnown(orgId);
    return this.client.adminGet<CreditPolicyDTO>(`/v1/admin/organizations/${orgId}/credit/policy`);
  }

  /**
   * Base gate accepts EITHER permission — an ORG_BUDGET_MANAGE caller must
   * still reach this route to set thresholdPercents, and a PLATFORM_ADMIN who
   * holds no org-scoped grant in :orgId must still reach it to set billing
   * terms (same dual-permission shape as AssistOrgConfigController.patch).
   * The finer-grained field-level split is enforced below: a body carrying any
   * PLATFORM_ONLY_CREDIT_POLICY_FIELDS entry is rejected unless the caller
   * holds a platform-level (organizationId=null) PLATFORM_ADMIN grant.
   */
  @Patch('credit/policy')
  @RequirePermissions([PermissionENUM.ORG_BUDGET_MANAGE, PermissionENUM.PLATFORM_ADMIN])
  @ApiOperation({
    summary: "Update the org's credit policy. thresholdPercents requires ORG_BUDGET_MANAGE; billing-terms fields (billingMode/billingPeriod/allotmentCredits/overageCapCredits/rolloverPercent/negotiatedOverageRateMicroCents) require PLATFORM_ADMIN.",
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiBody({ type: UpdateCreditPolicyDTO })
  @ApiOkResponse({ type: CreditPolicyDTO })
  @ApiForbiddenResponse({ description: 'Body contains a billing-terms field and the caller lacks a platform-level PLATFORM_ADMIN grant.' })
  async updateCreditPolicy(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Body() body: UpdateCreditPolicyDTO, @ActingUser() acting: ActingPerson): Promise<CreditPolicyDTO> {
    const touchesPlatformOnly = PLATFORM_ONLY_CREDIT_POLICY_FIELDS.some((f) => body[f] !== undefined);
    if (touchesPlatformOnly) {
      const isPlatformAdmin = acting.userPermissions.some((e) => e.organizationId === null && e.permissions.includes(PermissionENUM.PLATFORM_ADMIN));
      if (!isPlatformAdmin) {
        throw new ForbiddenException('Only PLATFORM_ADMIN may set billing-terms fields on the credit policy');
      }
    }
    await this.assertOrgKnown(orgId);
    const updated = await this.client.adminPatch<CreditPolicyDTO>(`/v1/admin/organizations/${orgId}/credit/policy`, body);
    this.events.emit('token_svc.credit_policy.updated', { orgId, platformFieldsTouched: touchesPlatformOnly, ...auditActorFields(auditActorOf(user)) });
    return updated;
  }

  /**
   * FLUX-UX-1 C3 (T7d) — the credit-denominated successor to the retired
   * `POST budget/check`, and gated identically (FLOW_READ): it prices a
   * hypothetical call, it does not read the org's balance. The balance half of
   * the old route lives on at `GET credit/balance` above.
   */
  @Post('credit/estimate')
  @HttpCode(200)
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'Price a planned LLM call in credits (no balance read, no reservation)' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiBody({ type: CreditEstimateRequestDTO })
  @ApiOkResponse({ type: CreditEstimateDTO })
  async creditEstimateFor(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() body: CreditEstimateRequestDTO): Promise<CreditEstimateDTO> {
    await this.assertOrgKnown(orgId);
    return this.creditEstimate.estimate(body);
  }

  @Get('credit/rate-card')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'Published credit rate card — tokens per credit for every PUBLISHED tier/version' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: CreditRateCardDTO })
  async creditRateCard(): Promise<CreditRateCardDTO> {
    // Not org-scoped on token-svc (public rate card, readable by any org member) —
    // no assertOrgKnown; :orgId stays in the route purely for URL-shape consistency
    // with the rest of this controller.
    // IMPORTANT-2 (Flux B final whole-branch review): this org-facing proxy ALWAYS
    // requests reference-identity masking — each PUBLISHED tier's provider/model is
    // opaque badge-adjacent data, not something a FLOW_READ org member should see.
    // Same enforcement point as the breakdown/usage.csv/usage siblings (SEC-B-01c/-04).
    return this.client.adminGet<CreditRateCardDTO>('/v1/credit/rate-card', { maskTierServed: true });
  }

  // ─── Task 7 (Flux Credit C): billing self-serve proxy ──────────────────────

  @Get('billing/subscription')
  @RequirePermissions(PermissionENUM.BILLING_MANAGE)
  @ApiOperation({ summary: 'Current plan + subscription status for the org' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ description: 'SubscriptionDTO — planKey/status/period/(Enterprise) terms.' })
  async billingSubscription(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<SubscriptionDTO> {
    await this.assertOrgKnown(orgId);
    return withBillingRouteGuard(() => this.client.adminGet<SubscriptionDTO>(`/v1/organizations/${orgId}/billing/subscription`));
  }

  @Get('billing/invoices')
  @RequirePermissions(PermissionENUM.BILLING_MANAGE)
  @ApiOperation({ summary: 'Stripe invoice history for the org' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiOkResponse({ description: 'Envelope: { items: InvoiceSummaryDTO[], nextCursor }.' })
  async billingInvoices(@Param('orgId', ParseUUIDPipe) orgId: string, @Query('cursor') cursor?: string, @Query('limit') limit?: string): Promise<InvoiceListDTO> {
    await this.assertOrgKnown(orgId);
    return withBillingRouteGuard(() => this.client.adminGet<InvoiceListDTO>(`/v1/organizations/${orgId}/billing/invoices`, { cursor, limit }));
  }

  @Post('billing/top-up-session')
  @HttpCode(200)
  @RequirePermissions(PermissionENUM.BILLING_MANAGE)
  @ApiOperation({ summary: 'Mint a Stripe top-up Checkout redirect URL' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiHeader({ name: 'Idempotency-Key', required: false, description: 'Optional caller-supplied key; forwarded verbatim to token-svc so a retry mints exactly one Checkout Session.' })
  @ApiOkResponse({ description: 'CheckoutSessionDTO — { url }.' })
  async billingTopUp(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() body: CheckoutSessionRequestDto, @Headers('idempotency-key') idempotencyKey?: string): Promise<CheckoutSessionDTO> {
    if (idempotencyKey !== undefined) assertIdempotencyKey(idempotencyKey);
    await this.assertOrgKnown(orgId);
    return withBillingRouteGuard(() => this.client.adminPost<CheckoutSessionDTO>(`/v1/organizations/${orgId}/billing/top-up-session`, body, undefined, undefined, idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined));
  }

  @Post('billing/subscribe-session')
  @HttpCode(200)
  @RequirePermissions(PermissionENUM.BILLING_MANAGE)
  @ApiOperation({ summary: 'Mint a Stripe subscription Checkout redirect URL (Team plan, card-required trial)' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiHeader({ name: 'Idempotency-Key', required: false, description: 'Optional caller-supplied key; forwarded verbatim to token-svc so a retry mints exactly one Checkout Session.' })
  @ApiOkResponse({ description: 'CheckoutSessionDTO — { url }.' })
  async billingSubscribe(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() body: CheckoutSessionRequestDto, @Headers('idempotency-key') idempotencyKey?: string): Promise<CheckoutSessionDTO> {
    if (idempotencyKey !== undefined) assertIdempotencyKey(idempotencyKey);
    await this.assertOrgKnown(orgId);
    return withBillingRouteGuard(() => this.client.adminPost<CheckoutSessionDTO>(`/v1/organizations/${orgId}/billing/subscribe-session`, body, undefined, undefined, idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined));
  }

  @Post('billing/portal-session')
  @HttpCode(200)
  @RequirePermissions(PermissionENUM.BILLING_MANAGE)
  @ApiOperation({ summary: 'Mint a Stripe Customer Portal session (card + invoice self-service)' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ description: 'PortalSessionDTO — { url }.' })
  async billingPortal(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() body: PortalSessionRequestDto): Promise<PortalSessionDTO> {
    await this.assertOrgKnown(orgId);
    return withBillingRouteGuard(() => this.client.adminPost<PortalSessionDTO>(`/v1/organizations/${orgId}/billing/portal-session`, body));
  }

  @Post('billing/cancel')
  @HttpCode(200)
  @RequirePermissions(PermissionENUM.BILLING_MANAGE)
  @ApiOperation({ summary: 'Cancel the subscription at period end (no mid-period credit clawback)' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ description: '{ canceled: true }' })
  async billingCancel(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<{ canceled: true }> {
    await this.assertOrgKnown(orgId);
    return withBillingRouteGuard(() => this.client.adminPost<{ canceled: true }>(`/v1/organizations/${orgId}/billing/cancel`));
  }

  // ─── Entitlements & meter usage self-service ────────────────────────────────

  @Get('entitlements')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'Unified entitlements snapshot (plan, feature flags, meter cap utilization, credits)' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  async entitlements(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<unknown> {
    await this.assertOrgKnown(orgId);
    return this.client.adminGet(`/v1/admin/organizations/${orgId}/entitlements`);
  }

  @Get('meter-usage/summary')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'Self-service rated period summary (LLM + meters + fees) for the org' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiQuery({ name: 'from', required: true, type: String, description: 'ISO-8601 lower bound (inclusive)' })
  @ApiQuery({ name: 'to', required: true, type: String, description: 'ISO-8601 upper bound (exclusive)' })
  async meterUsageSummary(@Param('orgId', ParseUUIDPipe) orgId: string, @Query('from') from: string, @Query('to') to: string): Promise<unknown> {
    assertIsoDate(from, 'from');
    assertIsoDate(to, 'to');
    assertDateOrder(from, to);
    await this.assertOrgKnown(orgId);
    return this.client.adminGet(`/v1/admin/organizations/${orgId}/rating-summary`, { from, to });
  }

  @Get('meter-usage/breakdown')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'Self-service time-bucketed meter usage breakdown for the org' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiQuery({ name: 'meterSlug', required: true, type: String })
  @ApiQuery({ name: 'from', required: true, type: String, description: 'ISO-8601 lower bound (inclusive)' })
  @ApiQuery({ name: 'to', required: true, type: String, description: 'ISO-8601 upper bound (exclusive)' })
  @ApiQuery({ name: 'granularity', required: false, enum: ['day', 'hour'] })
  @ApiQuery({ name: 'groupBy', required: false, type: String })
  async meterUsageBreakdown(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Query('meterSlug') meterSlug: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('granularity') granularity?: string,
    @Query('groupBy') groupBy?: string,
  ): Promise<unknown> {
    if (!meterSlug) throw new BadRequestException('meterSlug is required');
    assertIsoDate(from, 'from');
    assertIsoDate(to, 'to');
    assertDateOrder(from, to);
    await this.assertOrgKnown(orgId);
    return this.client.adminGet(`/v1/admin/organizations/${orgId}/meter-usage/breakdown`, { meterSlug, from, to, granularity, groupBy });
  }

  @Get('discounts')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'List active discounts for the organization' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  async listDiscounts(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<unknown> {
    await this.assertOrgKnown(orgId);
    return this.client.adminGet(`/v1/admin/organizations/${orgId}/discounts`, { status: 'ACTIVE' });
  }
}
