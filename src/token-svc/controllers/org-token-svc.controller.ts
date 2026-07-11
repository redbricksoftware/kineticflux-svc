import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, Logger, Param, ParseUUIDPipe, Post, Put, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import type { Response } from 'express';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { DailyUsageRollupResponseDTO } from '@kineticflux/shared-dto/cost/usageRollup.dto';
import { UsageBreakdownResponseDTO } from '@kineticflux/shared-dto/cost/usageBreakdown.dto';
import { TopFlowsResponseDTO } from '@kineticflux/shared-dto/cost/topFlows.dto';
import { UsageBreakdownDimensionENUM } from '@kineticflux/shared-dto/enums/usageBreakdownDimension.enum';
import { CreditBalanceDTO } from '@kineticflux/shared-dto/credit/creditBalance.dto';
import { CreditRateCardDTO } from '@kineticflux/shared-dto/credit/creditRateCard.dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { TokenSvcClientService } from '../services/token-svc-client.service.js';
import { OrgKeyResolverService } from '../services/org-key-resolver.service.js';
import { TokenSvcProvisioningService } from '../services/token-svc-provisioning.service.js';
import { TopFlowsEnrichmentService, TokenSvcTopFlowRunsResponse } from '../services/topFlowsEnrichment.service.js';
import { BudgetCheckDTO, BudgetVerdictDTO, OrgBudgetConfigDTO, UpdateOrgBudgetConfigDTO } from '../dto/index.js';

/** Over-fetch from token-svc so the post-enrichment re-aggregation has enough flowRunIds
 *  to deduplicate when multiple recent runs map to the same flow. Spec §4. */
const OVER_FETCH = 20;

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
  ) {}

  private async assertOrgKnown(orgId: string): Promise<void> {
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

  @Post('budget/check')
  @HttpCode(200)
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'Pre-flight budget check for a planned LLM call' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: BudgetVerdictDTO })
  async budgetCheck(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() body: BudgetCheckDTO): Promise<BudgetVerdictDTO> {
    await this.assertOrgKnown(orgId);
    // Per spec §5.3: in v1 (perOrgKeys=false) all org-self calls use the admin key.
    // The admin path includes the orgId in the URL, which scopes the answer.
    return this.client.adminPost<BudgetVerdictDTO>(`/v1/admin/organizations/${orgId}/budget/check`, body);
  }

  @Get('balances')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'Current budget verdict including remaining balances per period' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: BudgetVerdictDTO })
  async balances(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<BudgetVerdictDTO> {
    await this.assertOrgKnown(orgId);
    // Returns the full verdict (canProceed/currency/warningTriggered/remaining): the
    // token-svc-ui OrgBudgetStatus panel consumes .remaining, .currency, and
    // .warningTriggered off this response. Do NOT narrow to verdict.remaining —
    // that breaks the UI (svc e2e + token-svc-ui mocks would not catch it).
    return this.client.adminPost<BudgetVerdictDTO>(`/v1/admin/organizations/${orgId}/budget/check`, {});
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
    // upstream error (502 if headers not yet sent), and destroy the upstream Readable
    // on client disconnect so its socket is released rather than draining to /dev/null.
    upstream.data.on('error', (err: Error) => {
      this.log.warn(`usageCsv upstream stream error orgId=${orgId}: ${err.message}`);
      if (!res.headersSent) {
        res.status(502).end('upstream error');
      } else {
        res.destroy();
      }
      upstream.data.destroy();
    });

    res.on('close', () => {
      upstream.data.destroy();
    });

    upstream.data.pipe(res);
  }

  @Get('budget-config')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'Get budget caps for the org' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: OrgBudgetConfigDTO })
  async getBudgetConfig(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<OrgBudgetConfigDTO> {
    await this.assertOrgKnown(orgId);
    return this.client.adminGet<OrgBudgetConfigDTO>(`/v1/admin/organizations/${orgId}/budget-config`);
  }

  @Put('budget-config')
  @RequirePermissions(PermissionENUM.ORG_BUDGET_MANAGE)
  @ApiOperation({ summary: 'Update budget caps for the org' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: OrgBudgetConfigDTO })
  async updateBudgetConfig(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() body: UpdateOrgBudgetConfigDTO): Promise<OrgBudgetConfigDTO> {
    await this.assertOrgKnown(orgId);
    return this.client.adminPut<OrgBudgetConfigDTO>(`/v1/admin/organizations/${orgId}/budget-config`, body);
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
    const mappedBy = BY_ALIAS[by] ?? by;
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
    const raw = await this.client.adminGet<TokenSvcTopFlowRunsResponse>(`/v1/admin/usage/${orgId}/top-flow-runs`, { from, to, limit: OVER_FETCH });
    return this.enrichment.enrich(orgId, raw, topN);
  }

  // ─── Task 17b: credit balance + public rate card ────────────────────────────

  @Get('credit/balance')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'Org credit balance (grants − spent, floored)' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: CreditBalanceDTO })
  async creditBalance(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<CreditBalanceDTO> {
    await this.assertOrgKnown(orgId);
    return this.client.adminGet<CreditBalanceDTO>(`/v1/organizations/${orgId}/credit/balance`);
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
}
