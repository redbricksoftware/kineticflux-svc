import { Body, Controller, ForbiddenException, Get, HttpCode, Logger, Param, ParseUUIDPipe, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { DailyUsageRollupResponseDTO } from '@kineticflux/shared-dto/dist/cost/usageRollup.dto';
import { UsageBreakdownResponseDTO } from '@kineticflux/shared-dto/dist/cost/usageBreakdown.dto';
import { TopFlowsResponseDTO } from '@kineticflux/shared-dto/dist/cost/topFlows.dto';
import { UsageBreakdownDimensionENUM } from '@kineticflux/shared-dto/dist/shared/enums/usageBreakdownDimension.enum';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { TokenSvcClientService } from '../services/token-svc-client.service';
import { OrgKeyResolverService } from '../services/org-key-resolver.service';
import { TokenSvcProvisioningService } from '../services/token-svc-provisioning.service';
import { TopFlowsEnrichmentService, TokenSvcTopFlowRunsResponse } from '../services/topFlowsEnrichment.service';
import { BudgetCheckDTO, BudgetVerdictDTO, OrgBudgetConfigDTO, UpdateOrgBudgetConfigDTO, UsageBalancesDTO } from '../dto';

/** Over-fetch from token-svc so the post-enrichment re-aggregation has enough flowRunIds
 *  to deduplicate when multiple recent runs map to the same flow. Spec §4. */
const OVER_FETCH = 20;

/** Friendly alias map: web sends short tokens (e.g. 'flow') that map to the ENUM token-svc expects. */
const BY_ALIAS: Record<string, UsageBreakdownDimensionENUM> = {
  flow: UsageBreakdownDimensionENUM.FLOW_RUN_ID,
};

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
  @ApiOperation({ summary: 'Current accrued balances per period' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: UsageBalancesDTO })
  async balances(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<UsageBalancesDTO> {
    await this.assertOrgKnown(orgId);
    // Derive balances from a budget-check with no estimate — token-svc returns
    // remaining + period boundaries; we only return the balances slice the
    // library needs.
    const verdict = await this.client.adminPost<BudgetVerdictDTO>(`/v1/admin/organizations/${orgId}/budget/check`, {});
    return {
      day: verdict.remaining.day,
      week: verdict.remaining.week,
      month: verdict.remaining.month,
      year: verdict.remaining.year,
    };
  }

  @Get('usage')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'Paginated usage events for the calling org' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiQuery({ name: 'from', required: false, type: String })
  @ApiQuery({ name: 'to', required: false, type: String })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  async usage(@Param('orgId', ParseUUIDPipe) orgId: string, @Query('from') from?: string, @Query('to') to?: string, @Query('cursor') cursor?: string): Promise<unknown> {
    await this.assertOrgKnown(orgId);
    return this.client.adminGet(`/v1/admin/organizations/${orgId}/usage`, { from, to, cursor });
  }

  @Get('budget-config')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'Get budget caps for the org' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: OrgBudgetConfigDTO })
  async getBudgetConfig(
    @Param('orgId', ParseUUIDPipe) orgId: string,
  ): Promise<OrgBudgetConfigDTO> {
    await this.assertOrgKnown(orgId);
    return this.client.adminGet<OrgBudgetConfigDTO>(`/v1/admin/organizations/${orgId}/budget-config`);
  }

  @Put('budget-config')
  @RequirePermissions(PermissionENUM.ORG_BUDGET_MANAGE)
  @ApiOperation({ summary: 'Update budget caps for the org' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: OrgBudgetConfigDTO })
  async updateBudgetConfig(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Body() body: UpdateOrgBudgetConfigDTO,
  ): Promise<OrgBudgetConfigDTO> {
    await this.assertOrgKnown(orgId);
    return this.client.adminPut<OrgBudgetConfigDTO>(`/v1/admin/organizations/${orgId}/budget-config`, body);
  }

  @Get('usage/rollups')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'Daily usage rollups for the org' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiQuery({ name: 'from', required: true, type: String })
  @ApiQuery({ name: 'to', required: true, type: String })
  async getRollups(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Query('from') from: string,
    @Query('to') to: string,
  ): Promise<DailyUsageRollupResponseDTO> {
    return this.client.adminGet<DailyUsageRollupResponseDTO>(
      `/v1/admin/usage/${orgId}/rollups?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    );
  }

  @Get('usage/breakdown')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'Cost breakdown by vendor / model / flow' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiQuery({ name: 'from', required: true, type: String })
  @ApiQuery({ name: 'to', required: true, type: String })
  @ApiQuery({ name: 'by', required: true, enum: UsageBreakdownDimensionENUM })
  async getBreakdown(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('by') by: UsageBreakdownDimensionENUM,
  ): Promise<UsageBreakdownResponseDTO> {
    const mappedBy = BY_ALIAS[by as string] ?? by;
    return this.client.adminGet<UsageBreakdownResponseDTO>(
      `/v1/admin/usage/${orgId}/breakdown?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&by=${encodeURIComponent(mappedBy)}`,
    );
  }

  @Get('usage/top-flows')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'Top-N flows by spend, enriched with flow names' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiQuery({ name: 'from', required: true, type: String })
  @ApiQuery({ name: 'to', required: true, type: String })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  async getTopFlows(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('limit') limit?: string,
  ): Promise<TopFlowsResponseDTO> {
    const topN = Math.max(1, Math.min(50, Number(limit) || 5));
    const raw = await this.client.adminGet<TokenSvcTopFlowRunsResponse>(
      `/v1/admin/usage/${orgId}/top-flow-runs?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&limit=${OVER_FETCH}`,
    );
    return this.enrichment.enrich(orgId, raw, topN);
  }
}
