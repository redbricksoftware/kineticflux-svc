// svc/src/cost/cost-estimator.controller.ts
import {
  Body,
  Controller,
  Get,
  HttpException,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  UseGuards,
  Version,
} from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  Flow,
  FlowRun,
  FlowRunVertexResult,
  PermissionENUM,
  RunStatusENUM,
} from '@kineticflux/shared-dto';
import {
  CostEstimateRequestDTO,
  CostEstimateResponseDTO,
  CostEstimateSampleSizesDTO,
} from '@kineticflux/shared-dto/dist/cost/cost-estimate.dto';
import { AccessTokenGuard } from '../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { CostEstimatorService } from './cost-estimator.service';

@ApiTags('cost-estimate')
@ApiCookieAuth('jwt')
@ApiResponse({ status: 401, description: 'Not Authorized.' })
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@Controller('organizations/:orgId/flows/:flowId/cost-estimate')
export class CostEstimatorController {
  constructor(
    private readonly svc: CostEstimatorService,
    @InjectRepository(Flow, 'read') private readonly flowRepo: Repository<Flow>,
    @InjectRepository(FlowRun, 'read') private readonly runRepo: Repository<FlowRun>,
    @InjectRepository(FlowRunVertexResult, 'read') private readonly resultRepo: Repository<FlowRunVertexResult>,
  ) {}

  @ApiOperation({ summary: 'Estimate cost range for a flow before running.' })
  @ApiResponse({ status: 200, type: CostEstimateResponseDTO })
  @ApiResponse({ status: 404, description: 'Flow not found in org.' })
  @ApiResponse({ status: 422, description: 'Sample data required for one or more vertices.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @Version('1')
  @Post()
  async estimate(
    @Param('orgId') orgId: string,
    @Param('flowId') flowId: string,
    @Body() body: CostEstimateRequestDTO,
  ): Promise<CostEstimateResponseDTO> {
    await this.assertFlowInOrg(orgId, flowId);
    // Run propagateSizes once and reuse: missing-sample check feeds 422 here,
    // and the same SizePropagationResult feeds estimate() to skip a duplicate
    // topo walk.
    const sizes = this.svc.propagate(body.flowData, body.sampleSizesByVertexId);
    if (sizes.missingSampleVertexIds.length > 0) {
      throw new HttpException(
        { statusCode: 422, message: 'sample data required', missingSampleVertexIds: sizes.missingSampleVertexIds },
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    return this.svc.estimate(body, sizes);
  }

  @ApiOperation({ summary: 'Pre-fill cost-estimator sample sizes from the last successful run.' })
  @ApiResponse({ status: 200, type: CostEstimateSampleSizesDTO })
  @ApiResponse({ status: 404, description: 'Flow not found in org.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @Version('1')
  @Get('sample-sizes')
  async getSampleSizes(
    @Param('orgId') orgId: string,
    @Param('flowId') flowId: string,
  ): Promise<CostEstimateSampleSizesDTO> {
    await this.assertFlowInOrg(orgId, flowId);
    const lastRun = await this.runRepo.findOne({
      where: { flowId, organizationId: orgId, status: RunStatusENUM.SUCCEEDED },
      order: { standardFields: { createdDate: 'DESC' } },
    });
    if (!lastRun) return { sampleSizesByVertexId: {}, sourcedFromRunId: null };

    const rows = await this.resultRepo.find({
      where: { flowRunId: lastRun.flowRunId },
    });
    const sampleSizesByVertexId: Record<string, number> = {};
    for (const row of rows) {
      if (row.outputSummary && typeof row.outputSummary.size === 'number') {
        sampleSizesByVertexId[row.vertexId] = row.outputSummary.size;
      }
    }
    return { sampleSizesByVertexId, sourcedFromRunId: lastRun.flowRunId };
  }

  private async assertFlowInOrg(orgId: string, flowId: string): Promise<void> {
    const flow = await this.flowRepo.findOne({ where: { flowId, organizationId: orgId } });
    if (!flow) throw new NotFoundException(`flow ${flowId} not found in org ${orgId}`);
  }
}
