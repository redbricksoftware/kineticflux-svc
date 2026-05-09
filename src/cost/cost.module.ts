// svc/src/cost/cost.module.ts
import { Module, OnModuleInit } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, FlowRun, FlowRunVertexResult } from '@kineticflux/shared-dto';
import { ALL_MANIFESTS } from '@kineticflux/runner';
import type { ComponentManifestDTO } from '@kineticflux/shared-dto';
import { CostEstimatorService } from './cost-estimator.service';
import { CostEstimatorController } from './cost-estimator.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([Flow, FlowRun, FlowRunVertexResult], 'read'),
  ],
  providers: [CostEstimatorService],
  controllers: [CostEstimatorController],
  exports: [CostEstimatorService],
})
export class CostModule implements OnModuleInit {
  constructor(private readonly svc: CostEstimatorService) {}

  onModuleInit() {
    const manifestById: Record<string, ComponentManifestDTO> = {};
    for (const m of ALL_MANIFESTS) manifestById[m.componentId] = m;
    this.svc.setManifests(manifestById);
  }
}
