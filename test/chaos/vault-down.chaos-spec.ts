/**
 * CHAOS scenario 4 — **Vault is unreachable.**
 *
 * The audit's #2 failure mode: "Vault down at boot ⇒ crash-loop; at runtime ⇒
 * every credentialed feature 500s." Two `OnApplicationBootstrap` hooks
 * (`VaultPolicyProvisionerService`, `OrgVaultReconcilerService`) rethrew on ANY
 * Vault failure, so you could not roll or scale svc pods during a Vault outage
 * — and the same outage surfaced as 503 on one internal route and 500 on
 * another, so a runner could not tell whether to retry.
 *
 * Pinned here:
 *
 *  - **RES-SVC-6** — boot COMPLETES with `VAULT_ADDR` pointing at a dead port.
 *    The hooks warn and continue on a transport failure (a 403 still fails boot,
 *    because that is a real misconfiguration — not exercised here).
 *  - **RES-SVC-5** — `POST /internal/runs/:runId/resolve-secrets` answers 503,
 *    not 500, and carries a `Retry-After`, so the runner knows this is a
 *    "come back shortly", not a permanent failure.
 *
 * Vault is a dead PORT rather than a stopped container on purpose: "no Vault
 * listening" is precisely the condition, and a container would add a boot cost
 * for no extra fidelity. Postgres and Redis are real containers, because the app
 * must otherwise be fully healthy for the assertion to mean anything.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { CHAOS_PG_DB, CHAOS_PG_PASSWORD, CHAOS_PG_USER, reserveFreePort, startChaosPostgres, startChaosRedis, type ChaosContainer } from './helpers/chaosInfra.js';
import { httpServer, internalHmacHeaders, jsonBody } from '../helpers/http.js';

const INTERNAL_TOKEN = process.env.SVC_INTERNAL_TOKEN ?? 'chaos-internal-token-secret-for-testing';

/**
 * `VaultClient.vaultFetch` bounds every call at 5s. Two of them plus HTTP
 * overhead is the worst realistic case for one PHASE1 ref against a dead port
 * (which refuses instantly anyway).
 */
const VAULT_DOWN_BUDGET_MS = 15_000;

describe('chaos: Vault is unreachable', () => {
  let pgc: ChaosContainer;
  let redis: ChaosContainer;
  let app: INestApplication;
  let ds: DataSource;
  let orgId: string;
  let flowRunId: string;
  let secretRefId: string;

  beforeAll(async () => {
    [pgc, redis] = await Promise.all([startChaosPostgres(), startChaosRedis()]);

    process.env.DB_HOST = pgc.host;
    process.env.DB_PORT = String(pgc.hostPort);
    process.env.DB_USER = CHAOS_PG_USER;
    process.env.DB_PASSWORD = CHAOS_PG_PASSWORD;
    process.env.DB_NAME = CHAOS_PG_DB;
    process.env.DB_READ_NAME = CHAOS_PG_DB;
    process.env.REDIS_URL = `redis://${redis.host}:${redis.hostPort}`;
    // A reserved-but-unbound port: every Vault call is refused immediately.
    process.env.VAULT_ADDR = `http://127.0.0.1:${await reserveFreePort()}`;

    const { AppModule } = await import('../../src/app.module.js');
    const { Test } = await import('@nestjs/testing');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();

    // `bodyParser: false` + an explicit express.json with a `verify` hook is how
    // main.ts wires rawBody capture; InternalRunnerGuard's v2 HMAC binds
    // sha256(body), so without it every signed request fails verification and
    // the 503 assertion below would be a false negative on a 401.
    app = moduleRef.createNestApplication({ bodyParser: false });
    const captureRawBody = (req: IncomingMessage & { rawBody?: Buffer }, _res: ServerResponse, buf: Buffer): void => {
      req.rawBody = Buffer.from(buf);
    };
    app.use(express.json({ verify: captureRawBody }));
    await app.listen(0);

    ds = app.get(DataSource);
    ({ orgId, flowRunId, secretRefId } = await seedRunWithPhase1Secret(ds));
  });

  afterAll(async () => {
    try {
      if (ds?.isInitialized && orgId) {
        const { deleteSeededOrg } = await import('../helpers/seedFixtures.js');
        await deleteSeededOrg(ds, orgId).catch(() => undefined);
      }
      await app?.close();
    } finally {
      await Promise.allSettled([pgc?.stop(), redis?.stop()]);
    }
  });

  it('boots and binds a port with Vault unreachable (RES-SVC-6: log-and-continue, not crash-loop)', async () => {
    // Reaching this assertion at all is most of the proof — before RES-SVC-6 the
    // two OnApplicationBootstrap hooks rethrew and `app.listen()` never resolved.
    const addr = httpServer(app).address();
    expect(typeof addr === 'object' && addr !== null ? addr.port : 0).toBeGreaterThan(0);
    await request(httpServer(app)).get('/health').expect(200);
  });

  it('answers resolve-secrets with 503 + Retry-After instead of a 500, bounded', async () => {
    const path = `/internal/runs/${flowRunId}/resolve-secrets`;
    const body = { secretRefIds: [secretRefId] };

    const startedAt = Date.now();
    const res = await request(httpServer(app))
      .post(path)
      .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
      .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', path, body))
      .send(body);
    const elapsedMs = Date.now() - startedAt;

    expect(res.status).toBe(503);
    // A bare 503 tells a runner to retry but not when; RES-SVC-5/-12 made every
    // unavailability answer carry the hint.
    expect(res.headers['retry-after']).toBeDefined();
    expect(elapsedMs).toBeLessThan(VAULT_DOWN_BUDGET_MS);

    // The body must say Vault, not leak a storage path (svc-Vuln-5) and not be
    // the generic "Internal server error" the PHASE1 path used to produce.
    const parsed = jsonBody<{ message?: string }>(res);
    expect(JSON.stringify(parsed)).toMatch(/vault/i);
    expect(JSON.stringify(parsed)).not.toMatch(/Internal server error/);
  });

  it('still refuses an UNSIGNED internal call — a Vault outage is not an auth bypass', async () => {
    // Negative control. Without it, a 503 produced by something upstream of the
    // guard would satisfy the test above just as well.
    const res = await request(httpServer(app))
      .post(`/internal/runs/${flowRunId}/resolve-secrets`)
      .send({ secretRefIds: [secretRefId] });
    expect(res.status).toBe(401);
  });
});

/**
 * Minimum durable state the resolve-secrets path needs before it will reach
 * Vault at all: an org, a flow, a RUNNING FlowRun (it 403s on any other status)
 * and a PHASE1 SecretRef (PHASE2 would stop earlier at `VAULT_LOCKED`, since
 * K_derived is never warm on a fresh pod — a different failure, not this one).
 */
async function seedRunWithPhase1Secret(ds: DataSource): Promise<{ orgId: string; flowRunId: string; secretRefId: string }> {
  const { FlowRun, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, SecretKindENUM, SecretRef, SecretRefMigrationStateENUM } = await import('@kineticflux/shared-dto');
  const { seedOrgAndFlow } = await import('../helpers/seedFixtures.js');

  const { org, flow } = await seedOrgAndFlow(ds);

  const runRepo = ds.getRepository(FlowRun);
  const run = await runRepo.save(
    runRepo.create({
      organizationId: org.organizationId,
      flowId: flow.flowId,
      status: RunStatusENUM.RUNNING,
      triggeredBy: RunTriggerENUM.API,
      priorityTier: RunPriorityTierENUM.DEFAULT,
      attempt: 1,
      maxRetries: 3,
      autoRetry: false,
      inputs: {},
      flowSnapshot: flow as unknown as InstanceType<typeof FlowRun>['flowSnapshot'],
    }),
  );

  const secretRepo = ds.getRepository(SecretRef);
  const secret = await secretRepo.save(
    secretRepo.create({
      organizationId: org.organizationId,
      name: `chaos-secret-${randomUUID()}`,
      kind: SecretKindENUM.API_KEY,
      vaultPath: `orgs/${org.organizationId}/secrets/chaos`,
      isActive: true,
      migrationState: SecretRefMigrationStateENUM.PHASE1,
    }),
  );

  return { orgId: org.organizationId, flowRunId: run.flowRunId, secretRefId: secret.secretRefId };
}
