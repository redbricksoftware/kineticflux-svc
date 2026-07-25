import { JwtService } from '@nestjs/jwt';
import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { Test } from '@nestjs/testing';
import { Flow, type FlowGraph, FlowRun, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { httpServer, jsonBody } from '../helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg } from '../helpers/seedFixtures.js';
import { bootstrapTestUser, deleteBootstrappedUser } from '../helpers/authBootstrap.js';
import { ORG_RUN_RATE_LIMIT_PER_MIN } from '../../src/runs/guards/org-run-rate-limit.util.js';

type SeededFlow = Flow & { data: FlowGraph };

interface BulkRerunResult {
  accepted: string[];
  rejected: Array<{ flowRunId: string; reason: string }>;
}

/**
 * SVC-SEC-049/208 (e2e): rerun-bulk/rerun-failed reach the same BullMQ
 * run-enqueue path as POST .../flows/:flowId/runs but previously carried NO
 * per-org rate cap at all — a single rerun-failed call could re-enqueue up to
 * 500 runs, and a single rerun-bulk call up to 100, entirely bypassing the
 * 60/min OrgRunRateLimitGuard floor (SVC-SEC-208's exact "bypass by pivoting
 * to a bulk route" scenario). Fixed by weighting the shared per-org token
 * bucket by the ACTUAL resolved run count inside RunsBulkRerunService,
 * before any DB/queue work.
 *
 * This is the highest-blast-radius route in the W2.2 slice (up to 500
 * runs/call vs 1/call for the other four fixed routes), so it is the e2e
 * proof for the whole rate-limit theme rather than duplicating the same
 * 429-shape assertion across every route (those are unit/reflection-tested —
 * see org-run-rate-limit.guard.spec.ts, org-run-rate-limit.util.spec.ts, and
 * the *.controller.spec.ts guard-wiring assertions).
 */
describe('POST rerun-bulk / rerun-failed — per-org rate limit (e2e, SVC-SEC-049/208)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    jwt = app.get(JwtService);
    ds = app.get(DataSource);
  });

  afterAll(async () => {
    await app?.close();
  });

  async function seedTerminalRuns(flowId: string, organizationId: string, snapshot: FlowGraph, count: number): Promise<FlowRun[]> {
    const repo = ds.getRepository(FlowRun);
    const rows = Array.from({ length: count }, () =>
      repo.create({
        organizationId,
        flowId,
        status: RunStatusENUM.FAILED,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: false,
        inputs: {},
        flowSnapshot: snapshot,
        error: { type: 'Boom', message: 'kaboom' },
      }),
    );
    return repo.save(rows);
  }

  it(`rejects a single rerun-failed call resolving MORE than ${ORG_RUN_RATE_LIMIT_PER_MIN} terminal runs with 429 ORG_RUN_RATE_LIMIT_EXCEEDED, and re-enqueues NONE of them`, async () => {
    const { org, flow } = await seedOrgAndFlow(ds);
    const seedCount = ORG_RUN_RATE_LIMIT_PER_MIN + 1;
    await seedTerminalRuns(flow.flowId, org.organizationId, (flow as SeededFlow).data, seedCount);
    const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt);

    try {
      const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const until = new Date(Date.now() + 60 * 60 * 1000).toISOString();

      const res = await request(httpServer(app)).post(`/organizations/${org.organizationId}/runs/flows/${flow.flowId}/rerun-failed`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).send({ since, until });

      expect(res.status).toBe(429);
      expect(jsonBody<{ code: string }>(res).code).toBe('ORG_RUN_RATE_LIMIT_EXCEEDED');

      // Prove no wasted work happened before the 429: not one of the seeded
      // FAILED runs got a re-enqueued MANUAL_RERUN child.
      const rerunChildren = await ds.getRepository(FlowRun).count({ where: { organizationId: org.organizationId, flowId: flow.flowId, triggeredBy: RunTriggerENUM.MANUAL_RERUN } });
      expect(rerunChildren).toBe(0);
    } finally {
      await deleteSeededOrg(ds, org.organizationId);
      await deleteBootstrappedUser(ds, bootstrapped);
    }
  });

  it('accepts a rerun-bulk call comfortably under the cap and re-enqueues every requested run (no regression)', async () => {
    const { org, flow } = await seedOrgAndFlow(ds);
    const seeded = await seedTerminalRuns(flow.flowId, org.organizationId, (flow as SeededFlow).data, 2);
    const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt);

    try {
      const res = await request(httpServer(app))
        .post(`/organizations/${org.organizationId}/runs/rerun-bulk`)
        .set('Authorization', `Bearer ${bootstrapped.accessToken}`)
        .send({ flowRunIds: seeded.map((r) => r.flowRunId) })
        .expect(202);

      const body = jsonBody<BulkRerunResult>(res);
      expect(body.accepted).toHaveLength(2);
      expect(body.rejected).toHaveLength(0);
    } finally {
      await deleteSeededOrg(ds, org.organizationId);
      await deleteBootstrappedUser(ds, bootstrapped);
    }
  });
});
