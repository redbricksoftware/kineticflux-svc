// svc/src/cost/cost.module.ts
import { Module } from '@nestjs/common';
import { CostEstimatorService } from './cost-estimator.service';

// Controller wired in T10.
@Module({
  imports: [],
  providers: [CostEstimatorService],
  controllers: [],
  exports: [CostEstimatorService],
})
export class CostModule {}
