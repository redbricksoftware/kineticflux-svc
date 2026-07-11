import { Controller, Get, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { ServedModelDTO } from '@kineticflux/shared-dto/tiers/servedModel.dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { ServedModelService } from '../services/served-model.service.js';

/**
 * Per-run served-model disclosure read (Flux B Task 20). Only ever returns
 * populated rows when the org's model-disclosure setting is ON AND the caller
 * holds TIER_MODEL_DISCLOSE — see ServedModelDTO's JSDoc. Provider/model
 * identity must never reach clients through any other tier surface.
 */
@ApiTags('Tiers — Served Models')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks TIER_MODEL_DISCLOSE in this organization.' })
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@Controller('organizations/:orgId/runs/:flowRunId')
export class TierServedModelController {
  constructor(private readonly servedModel: ServedModelService) {}

  @Get('served-models')
  @RequirePermissions(PermissionENUM.TIER_MODEL_DISCLOSE)
  @ApiOperation({
    summary: 'Per-vertex served-model disclosure for a flow run.',
    description: [
      "Returns the actual provider/model that served each vertex's LLM call(s) on this run, sourced from usage_events.",
      "Empty (never an error) when the org's model-disclosure setting is OFF — this endpoint is intentionally opaque",
      'rather than distinguishing that case from a run with no served rows yet. A vertex that failed over to a backup',
      'candidate (circuit-breaker shed) appears as two rows for the same vertexId — intentional shed observability.',
    ].join(' '),
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowRunId', type: String, format: 'uuid', description: 'Flow run id' })
  @ApiOkResponse({ type: ServedModelDTO, isArray: true, description: 'Served-model rows (possibly empty).' })
  @ApiNotFoundResponse({ description: 'Run not found in this organization.' })
  async getForRun(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowRunId', ParseUUIDPipe) flowRunId: string): Promise<ServedModelDTO[]> {
    return this.servedModel.getForRun(orgId, flowRunId);
  }
}
