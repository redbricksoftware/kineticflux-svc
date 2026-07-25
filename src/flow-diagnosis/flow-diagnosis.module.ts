import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, FlowDiagnosis, FlowRun } from '@kineticflux/shared-dto';
import { AssistConfigModule } from '../assist-config/assist-config.module.js';
import { BudgetModule } from '../budget/budget.module.js';
import { CostModule } from '../cost/cost.module.js';
import { ComponentAIMetadataModule } from '../component-ai-metadata/component-ai-metadata.module.js';
import { FlowRunVertexResultsModule } from '../flowRunVertexResults/flowRunVertexResults.module.js';
import { TokenSvcModule } from '../token-svc/token-svc.module.js';
import { CostCalculatorService } from '../assist/services/cost-calculator.service.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { RunFailureDiagnosisConsumer } from './eventControllers/runFailure.consumer.js';
import { DiagnosisEligibilityService } from './services/diagnosisEligibility.service.js';
import { DiagnosisJobService } from './services/diagnosisJob.service.js';
import { DiagnosisSweepService } from './services/diagnosisSweep.service.js';

// AUTODIAG task 3: eligibility trigger (event consumer + 9-gate service +
// advisory-lock single-winner insert). Task 4: the real diagnosis job (context →
// prompt → single LLM call → token-svc metering → status writeback) + a boot-time
// orphan sweep (DiagnosisSweepService, OnApplicationBootstrap). Task 5 adds REST.
//
// Dual forFeature (default + 'read') keeps the read-replica repos injectable — the
// eligibility service reads on 'read', writes on the default writer; the job reads
// the run on 'read' and writes the diagnosis on the writer.
//
// CostCalculatorService is provided LOCALLY (its only dep, PricingCacheService,
// comes from CostModule) rather than by importing the heavy AssistModule — the job
// needs only the calculator, not the whole Assist stack. ComponentAIMetadataModule
// / TokenSvcModule supply resolveForComponent + recordUsageAdmin.
const ENTITIES = [FlowDiagnosis, Flow, FlowRun];

@Module({
  imports: [
    TypeOrmModule.forFeature(ENTITIES),
    TypeOrmModule.forFeature(ENTITIES, 'read'),
    BudgetModule,
    AssistConfigModule,
    FlowRunVertexResultsModule,
    CostModule,
    ComponentAIMetadataModule,
    TokenSvcModule,
  ],
  providers: [KFEventEmitterV2, CostCalculatorService, DiagnosisEligibilityService, DiagnosisJobService, DiagnosisSweepService, RunFailureDiagnosisConsumer],
  exports: [DiagnosisEligibilityService, DiagnosisJobService],
})
export class FlowDiagnosisModule {}
