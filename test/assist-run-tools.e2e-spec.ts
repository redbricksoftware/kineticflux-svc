/**
 * E2E integration test: Assist run-control tools (run_flow + get_run_error)
 * against a real Postgres (svc_test) database.
 *
 * Shape: Nest Test.createTestingModule with AppModule (real DB, real services).
 * The tool handlers are invoked directly via a hand-built AssistToolContext
 * wired to the DI-resolved RunsEnqueueService and RunInspectorService.
 * No BullMQ worker is spawned — we assert the QUEUED FlowRun row only, not
 * terminal status (avoids BullMQ race per project memory).
 *
 * Must-have assertions:
 *   1. run_flow creates a real, org-scoped FlowRun row with the correct
 *      organizationId, flowId, and triggeredBy = RunTriggerENUM.ASSIST.
 *   2. get_run_error with ctx.organizationId = orgA for a run owned by orgB
 *      does NOT return orgB's error (service yields NotFoundException because
 *      the WHERE clause includes organizationId — org isolation is enforced).
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { prodValidationPipe } from './helpers/validationPipe.js';
import { DataSource } from 'typeorm';
import { FlowRun, PermissionENUM, RoleENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { VaultClient } from '../src/secretRefs/services/vault.client.js';
import { AssistConfigService } from '../src/assist-config/services/assist-config.service.js';
import { RunsEnqueueService } from '../src/runs/services/runsEnqueue.service.js';
import { RunInspectorService } from '../src/runs/services/runInspector.service.js';
import { runFlowTool } from '../src/assist/tools/run/run-flow.tool.js';
import { getRunErrorTool } from '../src/assist/tools/run/get-run-error.tool.js';
import type { AssistToolContext } from '../src/assist/tools/types.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';

// ---------------------------------------------------------------------------
// Helper: build a minimal AssistToolContext for direct tool invocation.
// ---------------------------------------------------------------------------

function buildCtx(
  overrides: Pick<AssistToolContext, 'organizationId' | 'flowId' | 'actorUserId'> & {
    runsEnqueue: RunsEnqueueService;
    runInspector: RunInspectorService;
  },
): AssistToolContext {
  return {
    organizationId: overrides.organizationId,
    actorUserId: overrides.actorUserId,
    flowId: overrides.flowId,
    conversationId: 'conv-assist-run-test',
    messageId: 'msg-assist-run-test',
    workingFlowData: { nodes: [], edges: [] },
    emit: jest.fn(),
    services: {
      components: {},
      flows: {},
      templates: {},
      secretRefs: {},
      componentAiMetadata: {},
      connectorInstances: undefined,
      connectorRegistry: undefined,
      runsEnqueue: overrides.runsEnqueue,
      runsQuery: undefined as unknown as AssistToolContext['services']['runsQuery'],
      runsRerun: undefined as unknown as AssistToolContext['services']['runsRerun'],
      runsCancel: undefined as unknown as AssistToolContext['services']['runsCancel'],
      runInspector: overrides.runInspector,
    },
  };
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('Assist run-control tools — real-DB (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let runsEnqueue: RunsEnqueueService;
  let runInspector: RunInspectorService;

  // Tracked across tests so afterAll can always clean up even on mid-test failure.
  const seededOrgIds: string[] = [];
  const seededUsers: BootstrappedUser[] = [];

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      // Bypass Vault — we only care about DB writes, not secret storage.
      .overrideProvider(VaultClient)
      .useValue({
        write: jest.fn().mockResolvedValue(undefined),
        read: jest.fn().mockResolvedValue('value'),
        delete: jest.fn().mockResolvedValue(undefined),
        kvCurrentVersion: jest.fn().mockResolvedValue(1),
        kvDeleteMetadata: jest.fn().mockResolvedValue(undefined),
        writePolicy: jest.fn().mockResolvedValue(undefined),
      })
      // Bypass AssistConfigService — this suite never exercises the LLM path.
      .overrideProvider(AssistConfigService)
      .useValue({
        resolveForOrg: jest.fn().mockResolvedValue({
          status: 'OK',
          provider: 'ANTHROPIC',
          modelId: 'claude-opus-5-6',
          apiKey: 'sk-test',
          baseUrl: null,
        }),
      })
      .compile();

    app = module.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    runsEnqueue = module.get(RunsEnqueueService);
    runInspector = module.get(RunInspectorService);
  }, 60_000);

  afterAll(async () => {
    // Delete FlowRuns + orgs before bootstrapped users (FK: actorUserId).
    for (const orgId of seededOrgIds) {
      try {
        await ds.getRepository(FlowRun).delete({ organizationId: orgId });
        await deleteSeededOrg(ds, orgId);
      } catch {
        // best-effort
      }
    }
    for (const u of seededUsers) {
      try {
        await deleteBootstrappedUser(ds, u);
      } catch {
        // best-effort
      }
    }
    await app?.close();
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  // -------------------------------------------------------------------------
  // Assertion 1: run_flow creates a real, org-scoped FlowRun row.
  // -------------------------------------------------------------------------

  describe('runFlowTool.handler', () => {
    it('creates a FlowRun row with correct organizationId, flowId, triggeredBy=ASSIST, status=QUEUED', async () => {
      const { org, flow } = await seedOrgAndFlow(ds);
      seededOrgIds.push(org.organizationId);
      const user = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
      seededUsers.push(user);

      const ctx = buildCtx({
        organizationId: org.organizationId,
        flowId: flow.flowId,
        actorUserId: user.user.userId,
        runsEnqueue,
        runInspector,
      });

      // mode:'test' targets the draft version, which seedOrgAndFlow always creates.
      const result = (await runFlowTool.handler({ mode: 'test' }, ctx)) as {
        flowRunId: string;
        status: string;
      };

      // Handler must return a UUID flowRunId and the initial QUEUED status.
      expect(result.flowRunId).toMatch(/^[0-9a-f-]{36}$/);
      expect(result.status).toBe(RunStatusENUM.QUEUED);

      // Assert the DB row was written with the correct org-scoped fields.
      const row = await ds.getRepository(FlowRun).findOneOrFail({
        where: { flowRunId: result.flowRunId },
      });

      expect(row.organizationId).toBe(org.organizationId);
      expect(row.flowId).toBe(flow.flowId);
      expect(row.triggeredBy).toBe(RunTriggerENUM.ASSIST);
      expect(row.status).toBe(RunStatusENUM.QUEUED);
      expect(row.actorUserId).toBe(user.user.userId);
    });

    it('returned flowRunId and status match the persisted row', async () => {
      const { org, flow } = await seedOrgAndFlow(ds);
      seededOrgIds.push(org.organizationId);
      const user = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
      seededUsers.push(user);

      const ctx = buildCtx({
        organizationId: org.organizationId,
        flowId: flow.flowId,
        actorUserId: user.user.userId,
        runsEnqueue,
        runInspector,
      });

      const result = (await runFlowTool.handler({ mode: 'test' }, ctx)) as {
        flowRunId: string;
        status: string;
      };
      const row = await ds.getRepository(FlowRun).findOneOrFail({
        where: { flowRunId: result.flowRunId },
      });

      expect(result.flowRunId).toBe(row.flowRunId);
      expect(result.status).toBe(row.status);
    });
  });

  // -------------------------------------------------------------------------
  // Assertion 2: Cross-org isolation.
  // get_run_error scoped to orgA cannot read a run owned by orgB.
  // -------------------------------------------------------------------------

  describe('getRunErrorTool.handler — cross-org isolation', () => {
    it('throws NotFoundException when ctx.organizationId=orgA requests a run from orgB (no data leak)', async () => {
      // Seed org A — the actor's org.
      const { org: orgA, flow: flowA } = await seedOrgAndFlow(ds);
      seededOrgIds.push(orgA.organizationId);

      // Seed org B — owns the run we will attempt to cross-read.
      const { org: orgB, flow: flowB } = await seedOrgAndFlow(ds);
      seededOrgIds.push(orgB.organizationId);

      // Direct-INSERT a FAILED FlowRun in org B with a distinctive error payload.
      // Direct insert avoids any BullMQ worker race.
      const orgBError = { type: 'ORG_B_PRIVATE_ERROR', message: 'sensitive-org-b-data' };
      const runRepo = ds.getRepository(FlowRun);
      const orgBRun = await runRepo.save(
        runRepo.create({
          organizationId: orgB.organizationId,
          flowId: flowB.flowId,
          status: RunStatusENUM.FAILED,
          triggeredBy: RunTriggerENUM.API,
          priorityTier: RunPriorityTierENUM.DEFAULT,
          attempt: 1,
          maxRetries: 3,
          autoRetry: true,
          inputs: {},
          flowSnapshot: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
          error: orgBError,
          startedAt: new Date(Date.now() - 60_000),
          finishedAt: new Date(),
          parentFlowRunId: null,
          triggerId: null,
          actorUserId: null,
          workerId: null,
          result: null,
          vertexConfigHashes: null,
          seedOutputs: null,
          timeoutSeconds: null,
          heartbeatAt: null,
          enqueueNonce: null,
          targetVertexId: null,
        }),
      );

      // Build a context scoped to org A, but request org B's flowRunId.
      const ctxA = buildCtx({
        organizationId: orgA.organizationId,
        flowId: flowA.flowId,
        actorUserId: 'user-org-a',
        runsEnqueue,
        runInspector,
      });

      // RunInspectorService.getError includes organizationId in the WHERE clause,
      // so the read-replica query returns no row → NotFoundException is thrown.
      // The tool handler does not catch NotFoundException, so it propagates.
      let caughtError: unknown;
      let result: unknown;
      try {
        result = await getRunErrorTool.handler({ flowRunId: orgBRun.flowRunId }, ctxA);
      } catch (err) {
        caughtError = err;
      }

      // Primary assertion: the call must throw rather than return org B's payload.
      expect(caughtError).toBeDefined();

      // Belt-and-suspenders: if somehow the call succeeded, the result must not
      // contain org B's private error.
      if (result !== undefined) {
        expect(JSON.stringify(result)).not.toContain('sensitive-org-b-data');
      }
    });
  });
});
