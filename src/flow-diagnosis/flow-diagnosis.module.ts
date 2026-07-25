import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, FlowDiagnosis, FlowRun } from '@kineticflux/shared-dto';
import { AssistConfigModule } from '../assist-config/assist-config.module.js';
import { BudgetModule } from '../budget/budget.module.js';
import { FlowRunVertexResultsModule } from '../flowRunVertexResults/flowRunVertexResults.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { RunFailureDiagnosisConsumer } from './eventControllers/runFailure.consumer.js';
import { DiagnosisEligibilityService } from './services/diagnosisEligibility.service.js';
import { DiagnosisJobService } from './services/diagnosisJob.service.js';

// AUTODIAG task 3: eligibility trigger (event consumer + 9-gate service +
// advisory-lock single-winner insert). Task 4 replaces DiagnosisJobService's
// placeholder body; task 5 adds the REST endpoints. Dual forFeature (default +
// 'read') keeps the read-replica repos injectable — the eligibility service
// reads on 'read', writes the diagnosis row on the default writer. Budget /
// Assist / vertex-result services are pulled in via their owning modules'
// exports (BudgetGate, AssistConfigService, FlowRunVertexResultService).
const ENTITIES = [FlowDiagnosis, Flow, FlowRun];

@Module({
  imports: [
    TypeOrmModule.forFeature(ENTITIES),
    TypeOrmModule.forFeature(ENTITIES, 'read'),
    BudgetModule,
    AssistConfigModule,
    FlowRunVertexResultsModule,
  ],
  providers: [KFEventEmitterV2, DiagnosisEligibilityService, DiagnosisJobService, RunFailureDiagnosisConsumer],
  exports: [DiagnosisEligibilityService, DiagnosisJobService],
})
export class FlowDiagnosisModule {}
