// svc/src/cost/cost-estimator.controller.ts
import { Body, Controller, Get, HttpException, HttpStatus, NotFoundException, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Flow, FlowRun, FlowRunVertexResult, PermissionENUM } from '@kineticflux/shared-dto';
import { CostEstimateRequestDTO, CostEstimateResponseDTO, CostEstimateSampleSizesDTO } from '@kineticflux/shared-dto/cost/cost-estimate.dto';
import { AccessTokenGuard } from '../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../auth/decorators/permissions.decorator.js';
import { liveGraph } from '../flows/liveGraph.js';
import { CostEstimatorService } from './cost-estimator.service.js';
import { FlowSampleSizesService } from './flow-sample-sizes.service.js';

@ApiTags('cost-estimate')
@ApiBearerAuth()
@ApiResponse({ status: 401, description: 'Not Authorized.' })
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@Controller('organizations/:orgId/flows/:flowId/cost-estimate')
export class CostEstimatorController {
  constructor(
    private readonly svc: CostEstimatorService,
    private readonly flowSampleSizesService: FlowSampleSizesService,
    @InjectRepository(Flow, 'read') private readonly flowRepo: Repository<Flow>,
    @InjectRepository(FlowRun, 'read') private readonly runRepo: Repository<FlowRun>,
    @InjectRepository(FlowRunVertexResult, 'read') private readonly resultRepo: Repository<FlowRunVertexResult>,
  ) {}

  @ApiOperation({ summary: 'Estimate cost range for a flow before running.' })
  @ApiResponse({ status: 200, type: CostEstimateResponseDTO })
  @ApiResponse({ status: 404, description: 'Flow not found in org.' })
  @ApiResponse({ status: 422, description: 'Sample data required for one or more vertices.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @Post()
  async estimate(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Body() body: CostEstimateRequestDTO): Promise<CostEstimateResponseDTO> {
    await this.assertFlowInOrg(orgId, flowId);

    // What a run makes of older steps: one with an own provider does not cost credits. (D122)
    const flowData = liveGraph(body.flowData).graph;
    // Server-side merge: fetch per-Loop array lengths from the last successful run
    // and inject into the estimate input. The web client doesn't send these — the
    // server derives them from FlowRun.result.outputs via FlowSampleSizesService.
    const sample = await this.flowSampleSizesService.compute(orgId, flowId, flowData);
    const inputWithArrayLengths = {
      ...body,
      flowData,
      sampleArrayLengthsByLoopVertexId: sample.sampleArrayLengthsByLoopVertexId,
      atLimitVertexIds: sample.atLimitVertexIds.filter((id) => body.sampleSizesByVertexId[id] === sample.sampleSizesByVertexId[id]),
    };

    // Run propagateSizes once and reuse: missing-sample check feeds 422 here,
    // and the same SizePropagationResult feeds estimate() to skip a duplicate
    // topo walk.
    const sizes = this.svc.propagate(inputWithArrayLengths.flowData, inputWithArrayLengths.sampleSizesByVertexId);
    if (sizes.missingSampleVertexIds.length > 0) {
      throw new HttpException({ statusCode: 422, message: 'sample data required', missingSampleVertexIds: sizes.missingSampleVertexIds }, HttpStatus.UNPROCESSABLE_ENTITY);
    }
    return this.svc.estimate(inputWithArrayLengths, sizes);
  }

  @ApiOperation({ summary: 'Pre-fill cost-estimator sample sizes from the last successful run.' })
  @ApiResponse({ status: 200, type: CostEstimateSampleSizesDTO })
  @ApiResponse({ status: 404, description: 'Flow not found in org.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @Get('sample-sizes')
  async getSampleSizes(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string): Promise<CostEstimateSampleSizesDTO> {
    await this.assertFlowInOrg(orgId, flowId);
    const { sampleSizesByVertexId, sourcedFromRunId, sampleArrayLengthsByLoopVertexId } = await this.flowSampleSizesService.compute(orgId, flowId);
    return { sampleSizesByVertexId, sourcedFromRunId, sampleArrayLengthsByLoopVertexId };
  }

  private async assertFlowInOrg(orgId: string, flowId: string): Promise<void> {
    const flow = await this.flowRepo.findOne({ where: { flowId, organizationId: orgId } });
    if (!flow) throw new NotFoundException(`flow ${flowId} not found in org ${orgId}`);
  }
}
