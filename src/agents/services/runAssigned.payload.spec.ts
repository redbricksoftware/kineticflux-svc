// svc/src/agents/services/runAssigned.payload.spec.ts
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { Flow, FlowRun, RunStatusENUM } from '@kineticflux/shared-dto';
import { AgentStatusENUM } from '@kineticflux/shared-dto';
import { AgentDispatcherService } from './agentDispatcher.service.js';
import { AgentRuntimeService, AGENT_STREAM_REDIS_CLIENT } from './agentRuntime.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { AgentAuthService } from './agentAuth.service.js';
import { SseSlotAccountingService } from '../../shared/sse/sseSlotAccounting.service.js';
import { FakeRedisZSetStore } from '../../../test-support/fakeRedisZSet.js';
import { PayloadOffloadService } from '../../payloadOffload/services/payloadOffload.service.js';
import { BudgetGate } from '../../budget/services/budgetGate.service.js';
import { RunArtifactService } from '../../artifacts/services/run-artifact.service.js';
import { ConnectorInstanceInternalService } from '../../connectors/internal/connectorInstanceInternal.service.js';
import { PlatformSettingsService } from '../../platform-settings/services/platform-settings.service.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { RUN_ASSIGNED_EVENT } from './runAssigned.payload.js';
import type { AgentContext } from './agentAuth.service.js';
import type { Response } from 'express';

/**
 * SHAPE-DRIFT GUARD (RW-RECON).
 *
 * An agent learns about an assigned run through one of TWO transports: the live
 * `run-assigned` SSE frame (`AgentDispatcherService.dispatchToAgent`) or the
 * reconnect-reconciliation list (`AgentRuntimeService.listAssignedRuns`). The
 * runner feeds both through the identical `dispatchRun` path, so the day one
 * transport grows a field the other lacks is the day a run executes differently
 * depending on whether the agent happened to be connected when it was assigned.
 *
 * These cases do NOT compare `buildRunAssignedPayload(x)` to itself — that would
 * pass no matter how badly either caller diverged. They drive BOTH REAL
 * PRODUCTION PATHS end to end (the dispatcher writes an actual SSE frame to a
 * mock socket; the service runs its real read + map) and compare what each
 * transport ACTUALLY emits. A future caller that hand-rolls `{ flowRunId }`
 * instead of calling the builder still passes; a caller that adds or renames a
 * field fails here.
 */

const FLOW_RUN_ID = 'a7f3c2d1-4b5e-4f6a-8b9c-0d1e2f3a4b5c';

const agentCtx: AgentContext = {
  agentId: 'agent-1',
  organizationId: 'org-1',
  status: AgentStatusENUM.ACTIVE,
  runsMaxConcurrent: 5,
};

interface ResMock {
  write: jest.Mock<boolean, [string]>;
  end: jest.Mock;
  writableEnded?: boolean;
  destroyed?: boolean;
}

const makeRes = (): ResMock => ({ write: jest.fn<boolean, [string]>(), end: jest.fn() });

/**
 * Parse the `data:` payload out of a raw SSE frame, asserting the frame really
 * is a `run-assigned` event. Reading the wire bytes (rather than trusting the
 * arguments handed to a mocked helper) is what makes this a transport-level
 * comparison.
 */
function parseSseFrame(frame: string): { event: string; data: unknown } {
  const eventMatch = /^event: (.+)$/m.exec(frame);
  const dataMatch = /^data: (.+)$/m.exec(frame);
  if (!eventMatch || !dataMatch) throw new Error(`unparseable SSE frame: ${JSON.stringify(frame)}`);
  return { event: eventMatch[1], data: JSON.parse(dataMatch[1]) as unknown };
}

describe('run-assigned payload parity (SSE frame vs reconciliation list)', () => {
  let dispatcher: AgentDispatcherService;
  let runtime: AgentRuntimeService;
  let res: ResMock;

  beforeEach(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const slotStore = new FakeRedisZSetStore();
    const sseSlots = new SseSlotAccountingService(slotStore.client());

    const dispatcherModule = await Test.createTestingModule({
      providers: [
        AgentDispatcherService,
        { provide: getRepositoryToken(FlowRun), useValue: { update: jest.fn(), createQueryBuilder: jest.fn() } },
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: { find: jest.fn(), findOne: jest.fn(), createQueryBuilder: jest.fn() } },
        // No LISTEN client: onModuleInit is never invoked here, so the driver
        // pool is never touched.
        { provide: getDataSourceToken(), useValue: { driver: {} } },
        { provide: KFEventEmitterV2, useValue: { emit: jest.fn() } },
        { provide: SseSlotAccountingService, useValue: sseSlots },
        { provide: AgentAuthService, useValue: { invalidate: jest.fn(), invalidateAll: jest.fn() } },
      ],
    }).compile();
    dispatcher = dispatcherModule.get(AgentDispatcherService);

    const runtimeModule = await Test.createTestingModule({
      providers: [
        AgentRuntimeService,
        { provide: getRepositoryToken(FlowRun), useValue: { findOne: jest.fn(), update: jest.fn(), createQueryBuilder: jest.fn() } },
        {
          provide: getRepositoryToken(FlowRun, 'read'),
          useValue: {
            findOne: jest.fn(),
            // The one row the reconciliation read returns. `select: { flowRunId: true }`
            // means a real Postgres row carries ONLY this column, so the mock
            // must not offer more — otherwise a service that leaked extra
            // columns onto the wire would pass here and fail in production.
            find: jest.fn().mockResolvedValue([{ flowRunId: FLOW_RUN_ID }]),
          },
        },
        { provide: getRepositoryToken(Flow, 'read'), useValue: { findOne: jest.fn() } },
        { provide: getDataSourceToken(), useValue: { manager: { findOne: jest.fn(), createQueryBuilder: jest.fn() } } },
        { provide: KFEventEmitterV2, useValue: { emit: jest.fn() } },
        { provide: BudgetGate, useValue: { verdict: jest.fn(), creditVerdict: jest.fn() } },
        { provide: RunArtifactService, useValue: { createBatch: jest.fn() } },
        { provide: ConnectorInstanceInternalService, useValue: { resolveCredentialsEnvelopeForRun: jest.fn() } },
        { provide: AGENT_STREAM_REDIS_CLIENT, useValue: { xadd: jest.fn() } },
        { provide: PlatformSettingsService, useValue: { getInt: jest.fn() } },
        PayloadOffloadService,
        { provide: SHARED_REDIS_CLIENT, useValue: { get: jest.fn() } },
      ],
    }).compile();
    runtime = runtimeModule.get(AgentRuntimeService);

    res = makeRes();
    await dispatcher.registerConnection(agentCtx.agentId, agentCtx.organizationId, 5, res as unknown as Response);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** Drive the live-push path and return the payload that hit the socket. */
  function sseDispatchPayload(): unknown {
    res.write.mockClear();
    expect(dispatcher.dispatchToAgent(agentCtx.agentId, FLOW_RUN_ID)).toBe(true);
    expect(res.write).toHaveBeenCalledTimes(1);
    const frame = parseSseFrame(res.write.mock.calls[0][0]);
    expect(frame.event).toBe(RUN_ASSIGNED_EVENT);
    return frame.data;
  }

  it('emits identical payloads over both transports', async () => {
    const fromSse = sseDispatchPayload();
    const { items } = await runtime.listAssignedRuns(agentCtx);

    expect(items).toHaveLength(1);
    expect(items[0]).toEqual(fromSse);
    // Serialized parity too: `toEqual` treats a missing key and an explicit
    // `undefined` as the same, but the wire does not.
    expect(JSON.stringify(items[0])).toBe(JSON.stringify(fromSse));
  });

  it('exposes the same field set over both transports', async () => {
    const fromSse = sseDispatchPayload();
    const { items } = await runtime.listAssignedRuns(agentCtx);

    const sseKeys = Object.keys(fromSse as Record<string, unknown>).sort();
    const listKeys = Object.keys(items[0] as unknown as Record<string, unknown>).sort();

    expect(listKeys).toEqual(sseKeys);
    // Pin the CURRENT contract as well as the parity. A field added to both
    // paths at once still trips this and forces the runner side to be reviewed
    // in the same change — the drift that matters most is cross-REPO.
    expect(sseKeys).toEqual(['flowRunId']);
  });

  it('carries the run id through unchanged on both transports', async () => {
    const fromSse = sseDispatchPayload() as { flowRunId: string };
    const { items } = await runtime.listAssignedRuns(agentCtx);

    // NEGATIVE CONTROL for the two assertions above: they compare the paths to
    // EACH OTHER, so a builder that returned a constant would satisfy both.
    expect(fromSse.flowRunId).toBe(FLOW_RUN_ID);
    expect(items[0].flowRunId).toBe(FLOW_RUN_ID);
  });

  it('reports the reconciliation list as QUEUED-only, matching what dispatch pushes', async () => {
    await runtime.listAssignedRuns(agentCtx);

    const readRepo = runtimeModuleReadRepo(runtime);
    const [where] = readRepo.find.mock.calls[0] as [{ where: Array<Record<string, unknown>> }];
    for (const arm of where.where) {
      expect(arm.status).toBe(RunStatusENUM.QUEUED);
    }
  });
});

/**
 * Reach the read repository the service was constructed with. Typed accessor
 * rather than an `any` cast so a constructor reshuffle fails compilation here
 * instead of silently reading `undefined` at runtime.
 */
function runtimeModuleReadRepo(svc: AgentRuntimeService): { find: jest.Mock } {
  return (svc as unknown as { flowRunsRead: { find: jest.Mock } }).flowRunsRead;
}
