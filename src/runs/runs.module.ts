import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { defaultRedisUrl, makeRedisClient } from '../shared/redisClientFactory.js';
import { SHARED_REDIS_COMMAND_TIMEOUT_MS } from '../shared/shared.constants.js';
import { bullmqQueueShutdownGuardProvider } from '../shared/bullmqShutdownGuard.js';
import { Flow, FlowDiagnosis, FlowRun, FlowRunVertexResult, FlowVersion, Organization, RUN_QUEUE_BY_TIER } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { ArtifactsModule } from '../artifacts/artifacts.module.js';
import { BudgetModule } from '../budget/budget.module.js';
import { TokenSvcModule } from '../token-svc/token-svc.module.js';
import { InternalRunnerGuard } from '../artifacts/guards/internal-runner.guard.js';
import { SseGatewayInternalGuard } from '../artifacts/guards/sse-gateway-internal.guard.js';
import { IB_REDIS_CLIENT } from '../runEvents/services/runEvents.service.js';
import { OrgRunRateLimitGuard } from './guards/org-run-rate-limit.guard.js';
import { FlowExecutionController } from './controllers/flowExecution.controller.js';
import { FlowLatestVertexOutputController } from './controllers/flowLatestVertexOutput.controller.js';
import { FlowPartialRunController } from './controllers/flowPartialRun.controller.js';
import { InternalRunOwnerController } from './controllers/internalRunOwner.controller.js';
import { InternalRunTerminalController } from './controllers/internalRunTerminal.controller.js';
import { RunInspectorController } from './controllers/runInspector.controller.js';
import { RunsController } from './controllers/runs.controller.js';
import { FlowComputeChargeEventController } from './eventControllers/flowComputeCharge.eventController.js';
import { LostRunEventController } from './eventControllers/lostRun.eventController.js';
import { runSubscribeRedisProvider } from './redis/runSubscribe.provider.js';
import { FlowComputeSweepSchedule } from './schedules/flowComputeSweep.schedule.js';
import { StoppedComputeSchedule } from './schedules/stoppedCompute.schedule.js';
import { FlowComputeChargeService } from './services/flowComputeCharge.service.js';
import { RefusedFlowCompute } from './entities/refusedFlowCompute.entity.js';
import { RunInspectorService } from './services/runInspector.service.js';
import { RunTerminalWaiter } from './services/runTerminalWaiter.service.js';
import { RunsBulkRerunService } from './services/runsBulkRerun.service.js';
import { RunsCancelService } from './services/runsCancel.service.js';
import { RunsChainService } from './services/runsChain.service.js';
import { RunsEnqueueService } from './services/runsEnqueue.service.js';
import { RunsQueryService } from './services/runsQuery.service.js';
import { RunsReconcilerService } from './services/runsReconciler.service.js';
import { RunsRerunService } from './services/runsRerun.service.js';
import { VertexRunService } from './services/vertexRun.service.js';

// FlowRunVertexResult: RunsReconcilerService flips orphaned BUILDING rows to CANCELLED, and
// RunInspectorService reads the outputs of the vertices.
const ENTITIES = [Flow, FlowRun, FlowRunVertexResult, FlowVersion, Organization];
// Read-only: RunsQueryService.list's hasDiagnosis badge (AUTODIAG task 5) only
// ever reads FlowDiagnosis (a raw grouped query, never writes it here) — the
// writer-side FlowDiagnosis repo lives in FlowDiagnosisModule.
const READ_ONLY_ENTITIES = [FlowDiagnosis];

@Module({
  imports: [
    AuthModule,
    ArtifactsModule,
    BudgetModule,
    // FlowComputeChargeService counts the runtime of an ended run at token-svc, and
    // FlowComputeSweepSchedule repeats whatever that missed — hence SchedulerRegistry.
    TokenSvcModule,
    TypeOrmModule.forFeature([...ENTITIES, RefusedFlowCompute]),
    TypeOrmModule.forFeature([...ENTITIES, ...READ_ONLY_ENTITIES], 'read'),
    BullModule.registerQueue({ name: RUN_QUEUE_BY_TIER.DEFAULT }, { name: RUN_QUEUE_BY_TIER.HIGH }, { name: RUN_QUEUE_BY_TIER.LOW }),
  ],
  providers: [
    KFEventEmitterV2,
    InternalRunnerGuard,
    SseGatewayInternalGuard,
    OrgRunRateLimitGuard,
    RunsEnqueueService,
    RunsRerunService,
    RunsBulkRerunService,
    RunsCancelService,
    RunsChainService,
    RunsQueryService,
    RunsReconcilerService,
    VertexRunService,
    RunInspectorService,
    FlowComputeChargeService,
    FlowComputeChargeEventController,
    LostRunEventController,
    FlowComputeSweepSchedule,
    StoppedComputeSchedule,
    // Blocking bridge shared by every synchronous route layered over async
    // worker execution: the MCP `tools/call` dispatcher and VertexRunService.
    // Owned here (not by McpServersModule, which imports this module) because
    // it is a FlowRun-domain primitive.
    RunTerminalWaiter,
    runSubscribeRedisProvider,
    // Redis client for OrgRunRateLimitGuard (XC-dos-limits-F3).
    {
      provide: IB_REDIS_CLIENT,
      useFactory: () =>
        makeRedisClient('RunsModule IB_REDIS_CLIENT', defaultRedisUrl(), {
          maxRetriesPerRequest: null,
          // Command-only client: see the rule in redisClientFactory.ts.
          commandTimeout: SHARED_REDIS_COMMAND_TIMEOUT_MS,
        }),
    },
    // SHUTDOWN-DRAIN-HANG: closes this module's own queue instances — see bullmqShutdownGuard.ts.
    bullmqQueueShutdownGuardProvider([RUN_QUEUE_BY_TIER.DEFAULT, RUN_QUEUE_BY_TIER.HIGH, RUN_QUEUE_BY_TIER.LOW]),
  ],
  exports: [RunsEnqueueService, RunsRerunService, RunsBulkRerunService, RunsCancelService, RunsQueryService, VertexRunService, RunInspectorService, RunTerminalWaiter],
  controllers: [FlowExecutionController, FlowPartialRunController, InternalRunOwnerController, InternalRunTerminalController, RunsController, RunInspectorController, FlowLatestVertexOutputController],
})
export class RunsModule {}
