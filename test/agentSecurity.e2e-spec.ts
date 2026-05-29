// svc/test/agentSecurity.e2e-spec.ts
//
// E2E security matrix for the agent subsystem:
//   - Cross-org isolation: snapshot / start reject runs that belong to another org
//   - OTT lifecycle: expired and reused registration tokens are rejected
//   - Revocation: revoked agent's session token is rejected on runtime endpoints
//   - IP allowlist: source IP not matching egressIpAllowlist → 401
//
// All tests use direct Postgres inserts for FlowRun seeding (per feedback:
// local BullMQ worker races UPDATE to flow_runs in dev; direct INSERT is the
// authoritative test pattern).

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import {
  Agent,
  AgentStatusENUM,
  Flow,
  FlowRun,
  PermissionENUM,
  RoleENUM,
  RunPriorityTierENUM,
  RunStatusENUM,
  RunTriggerENUM,
} from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';

// ---------------------------------------------------------------------------
// Helper: create + register an agent, returning the live sessionToken
// ---------------------------------------------------------------------------

async function createAndRegisterAgent(
  server: ReturnType<INestApplication['getHttpServer']>,
  ds: DataSource,
  orgId: string,
  adminToken: string,
  opts?: { name?: string; egressIpAllowlist?: string[] },
): Promise<{ agentId: string; sessionToken: string }> {
  const createRes = await request(server)
    .post(`/organizations/${orgId}/agents`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ name: opts?.name ?? 'security-test-agent', egressIpAllowlist: opts?.egressIpAllowlist })
    .expect(201);

  const { agentId, registrationToken } = createRes.body as { agentId: string; registrationToken: string };

  const regRes = await request(server)
    .post('/agent/register')
    .send({ agentId, registrationToken })
    .expect(201);

  return { agentId, sessionToken: (regRes.body as { sessionToken: string }).sessionToken };
}

// ---------------------------------------------------------------------------
// Helper: seed a QUEUED FlowRun targeting a specific agent
// ---------------------------------------------------------------------------

async function seedQueuedFlowRun(
  ds: DataSource,
  fixture: SeededFixture,
  orgId: string,
  actorUserId: string,
  targetAgentId: string,
): Promise<string> {
  const flowRunRepo = ds.getRepository(FlowRun);
  const flowRun = await flowRunRepo.save(
    flowRunRepo.create({
      flowId: fixture.flow.flowId,
      organizationId: orgId,
      status: RunStatusENUM.QUEUED,
      executionTargetAgentId: targetAgentId,
      actorUserId,
      triggeredBy: RunTriggerENUM.API,
      priorityTier: RunPriorityTierENUM.DEFAULT,
      attempt: 1,
      maxRetries: 0,
      autoRetry: false,
      inputs: {},
      flowSnapshot: (fixture.flow as typeof fixture.flow & { data?: unknown }).data ?? { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
    } as Partial<FlowRun>),
  );
  return flowRun.flowRunId;
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('Agent Security (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  let fixtureA: SeededFixture;
  let orgAId: string;
  let adminA: BootstrappedUser;

  let fixtureB: SeededFixture;
  let orgBId: string;
  let adminB: BootstrappedUser;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    // Seed two independent orgs — each gets its own flow fixture
    fixtureA = await seedOrgAndFlow(ds);
    orgAId = fixtureA.org.organizationId;
    adminA = await bootstrapTestUser(
      ds,
      orgAId,
      jwt,
      [
        PermissionENUM.AGENT_CREATE,
        PermissionENUM.AGENT_READ,
        PermissionENUM.AGENT_UPDATE,
        PermissionENUM.AGENT_DELETE,
      ],
      RoleENUM.ADMIN,
    );

    fixtureB = await seedOrgAndFlow(ds);
    orgBId = fixtureB.org.organizationId;
    adminB = await bootstrapTestUser(
      ds,
      orgBId,
      jwt,
      [
        PermissionENUM.AGENT_CREATE,
        PermissionENUM.AGENT_READ,
        PermissionENUM.AGENT_UPDATE,
        PermissionENUM.AGENT_DELETE,
      ],
      RoleENUM.ADMIN,
    );
  });

  afterAll(async () => {
    // Delete in FK order: FlowRuns → Agents → Org fixture (which drops flows, versions, org)
    try { await ds.getRepository(FlowRun).delete({ organizationId: orgAId }); } catch { /* best-effort */ }
    try { await ds.getRepository(FlowRun).delete({ organizationId: orgBId }); } catch { /* best-effort */ }
    try { await ds.getRepository(Agent).delete({ organizationId: orgAId }); } catch { /* best-effort */ }
    try { await ds.getRepository(Agent).delete({ organizationId: orgBId }); } catch { /* best-effort */ }
    try { await deleteSeededOrg(ds, orgAId); } catch { /* best-effort */ }
    try { await deleteSeededOrg(ds, orgBId); } catch { /* best-effort */ }
    try { await deleteBootstrappedUser(ds, adminA); } catch { /* best-effort */ }
    try { await deleteBootstrappedUser(ds, adminB); } catch { /* best-effort */ }
    await app.close();
  });

  // =========================================================================
  // 1. Cross-org isolation
  // =========================================================================

  describe('cross-org isolation', () => {
    // Agent A belongs to org A.
    // FlowRun R belongs to org B but has executionTargetAgentId = agentA.
    // Agent A's session token must not let it fetch R's snapshot — it's in a
    // different org than the agent context (agentCtx.organizationId = orgA,
    // FlowRun.organizationId = orgB).

    it('getSnapshot for FlowRun in wrong org → 404', async () => {
      const server = app.getHttpServer();

      // Create + register agent in org A
      const { agentId: agentAId, sessionToken: sessionA } = await createAndRegisterAgent(
        server, ds, orgAId, adminA.accessToken, { name: 'cross-org-agent-a' },
      );

      // Seed a FlowRun in org B whose executionTargetAgentId points to agentA.
      // This is a data-integrity anomaly (the run belongs to org B but targets
      // org A's agent), but the service must reject it — it should never
      // expose org B's run data to org A's agent.
      const flowRunId = await seedQueuedFlowRun(
        ds, fixtureB, orgBId, adminB.user.userId, agentAId,
      );

      // Agent A attempts to fetch the snapshot → 404 (org scope mismatch)
      await request(server)
        .get(`/agent/runs/${flowRunId}/snapshot`)
        .set('Authorization', `Bearer ${sessionA}`)
        .expect(404);

      // Cleanup
      await ds.getRepository(FlowRun).delete({ flowRunId });
      await ds.getRepository(Agent).delete({ agentId: agentAId, organizationId: orgAId });
    });

    // FlowRun R is correctly in org B and targets agent B.
    // Agent A (in org A) must not be able to claim / start R.

    it('claimStart for FlowRun targeted at a different agent → 409', async () => {
      const server = app.getHttpServer();

      // Create + register agent A (org A) and agent B (org B)
      const { agentId: agentAId, sessionToken: sessionA } = await createAndRegisterAgent(
        server, ds, orgAId, adminA.accessToken, { name: 'cross-agent-claim-a' },
      );
      const { agentId: agentBId, sessionToken: _sessionB } = await createAndRegisterAgent(
        server, ds, orgBId, adminB.accessToken, { name: 'cross-agent-claim-b' },
      );

      // Seed a FlowRun in org B, targeted at agent B
      const flowRunId = await seedQueuedFlowRun(
        ds, fixtureB, orgBId, adminB.user.userId, agentBId,
      );

      // Agent A tries to start the run — wrong agentId AND wrong org → 409
      await request(server)
        .post(`/agent/runs/${flowRunId}/start`)
        .set('Authorization', `Bearer ${sessionA}`)
        .expect(409);

      // Cleanup
      await ds.getRepository(FlowRun).delete({ flowRunId });
      await ds.getRepository(Agent).delete({ agentId: agentAId, organizationId: orgAId });
      await ds.getRepository(Agent).delete({ agentId: agentBId, organizationId: orgBId });
    });
  });

  // =========================================================================
  // 2. OTT lifecycle
  // =========================================================================

  describe('OTT lifecycle', () => {
    // Expired OTT: the token hash is valid but registrationTokenExpiresAt is in
    // the past.  The service verifies token *then* checks expiry, so we must
    // first obtain the real plaintext OTT (via POST /agents) and then manually
    // back-date registrationTokenExpiresAt in Postgres before calling /register.

    it('expired registrationToken → POST /agent/register → 401', async () => {
      const server = app.getHttpServer();

      // Create an agent — captures the plain-text OTT
      const createRes = await request(server)
        .post(`/organizations/${orgAId}/agents`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .send({ name: 'expired-ott-agent' })
        .expect(201);

      const { agentId, registrationToken } = createRes.body as {
        agentId: string;
        registrationToken: string;
      };

      // Back-date the expiry so the token appears expired
      await ds.getRepository(Agent).update(
        { agentId },
        { registrationTokenExpiresAt: new Date(Date.now() - 10_000) },
      );

      // Attempt registration → 401 (expired)
      await request(server)
        .post('/agent/register')
        .send({ agentId, registrationToken })
        .expect(401);

      // Cleanup — agent is still PENDING_REGISTRATION; delete it
      await ds.getRepository(Agent).delete({ agentId, organizationId: orgAId });
    });

    // Reused (consumed) OTT: after a successful registration the agent transitions
    // to ACTIVE and the service throws ConflictException for any subsequent
    // /register call with the same agentId.

    it('already-registered (ACTIVE) agent → POST /agent/register again → 401', async () => {
      const server = app.getHttpServer();

      // Create + register agent successfully
      const createRes = await request(server)
        .post(`/organizations/${orgAId}/agents`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .send({ name: 'reused-ott-agent' })
        .expect(201);

      const { agentId, registrationToken } = createRes.body as {
        agentId: string;
        registrationToken: string;
      };

      // First registration succeeds
      await request(server)
        .post('/agent/register')
        .send({ agentId, registrationToken })
        .expect(201);

      // Second attempt with the same OTT → 401 (agent is no longer PENDING — opaque error)
      await request(server)
        .post('/agent/register')
        .send({ agentId, registrationToken })
        .expect(401);

      // Cleanup
      await ds.getRepository(Agent).delete({ agentId, organizationId: orgAId });
    });
  });

  // =========================================================================
  // 3. Revocation
  // =========================================================================

  describe('revocation', () => {
    // After POST /organizations/:orgId/agents/:agentId/revoke the agent's
    // sessionTokenHash is nulled and the in-process auth cache entry is
    // invalidated.  The old session token must not authenticate runtime calls.

    it('revoked agent sessionToken → POST /agent/runs/:flowRunId/heartbeat → 401', async () => {
      const server = app.getHttpServer();

      // Create + register agent
      const { agentId, sessionToken } = await createAndRegisterAgent(
        server, ds, orgAId, adminA.accessToken, { name: 'revoke-test-agent' },
      );

      // Seed a QUEUED run so we have a valid flowRunId to heartbeat against
      const flowRunId = await seedQueuedFlowRun(
        ds, fixtureA, orgAId, adminA.user.userId, agentId,
      );

      // Mark the run RUNNING directly — heartbeat requires RUNNING status
      await ds.getRepository(FlowRun).update(
        { flowRunId },
        { status: RunStatusENUM.RUNNING, startedAt: new Date(), workerId: `agent:${agentId}` },
      );

      // Confirm heartbeat works before revocation
      await request(server)
        .post(`/agent/runs/${flowRunId}/heartbeat`)
        .set('Authorization', `Bearer ${sessionToken}`)
        .expect(204);

      // Revoke the agent
      await request(server)
        .post(`/organizations/${orgAId}/agents/${agentId}/revoke`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .expect(204);

      // Same session token is now rejected
      await request(server)
        .post(`/agent/runs/${flowRunId}/heartbeat`)
        .set('Authorization', `Bearer ${sessionToken}`)
        .expect(401);

      // Cleanup
      await ds.getRepository(FlowRun).delete({ flowRunId });
      await ds.getRepository(Agent).delete({ agentId, organizationId: orgAId });
    });
  });

  // =========================================================================
  // 3b. One-per-org constraint (G1)
  // =========================================================================

  describe('one-per-org constraint', () => {
    it('POST /organizations/:orgId/agents → 409 when org already has an agent', async () => {
      const server = app.getHttpServer();

      // Create first agent (stays PENDING or register it to ACTIVE)
      const { agentId } = await createAndRegisterAgent(
        server, ds, orgAId, adminA.accessToken, { name: 'one-per-org-first' },
      );

      // Attempt to create a second → 409
      await request(server)
        .post(`/organizations/${orgAId}/agents`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .send({ name: 'one-per-org-second' })
        .expect(409);

      // Cleanup
      await ds.getRepository(Agent).delete({ agentId, organizationId: orgAId });
    });
  });

  // =========================================================================
  // 3c. Session token rotation (G2)
  // =========================================================================

  describe('session token rotation', () => {
    it('old sessionToken → 401 after rotation; new token works', async () => {
      const server = app.getHttpServer();

      const { agentId, sessionToken: oldToken } = await createAndRegisterAgent(
        server, ds, orgAId, adminA.accessToken, { name: 'rotation-test-agent' },
      );

      // Seed a RUNNING FlowRun so we can heartbeat against it
      const flowRunId = await seedQueuedFlowRun(ds, fixtureA, orgAId, adminA.user.userId, agentId);
      await ds.getRepository(FlowRun).update(
        { flowRunId },
        { status: RunStatusENUM.RUNNING, startedAt: new Date(), workerId: `agent:${agentId}` },
      );

      // Confirm old token works before rotation
      await request(server)
        .post(`/agent/runs/${flowRunId}/heartbeat`)
        .set('Authorization', `Bearer ${oldToken}`)
        .expect(204);

      // Rotate session token
      const rotateRes = await request(server)
        .post(`/organizations/${orgAId}/agents/${agentId}/rotate-session-token`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .expect(200);

      const newToken = rotateRes.body.sessionToken;
      expect(newToken).toBeDefined();
      expect(newToken).not.toBe(oldToken);

      // Old token → 401
      await request(server)
        .post(`/agent/runs/${flowRunId}/heartbeat`)
        .set('Authorization', `Bearer ${oldToken}`)
        .expect(401);

      // New token → 204
      await request(server)
        .post(`/agent/runs/${flowRunId}/heartbeat`)
        .set('Authorization', `Bearer ${newToken}`)
        .expect(204);

      // Cleanup
      await ds.getRepository(FlowRun).delete({ flowRunId });
      await ds.getRepository(Agent).delete({ agentId, organizationId: orgAId });
    });
  });

  // =========================================================================
  // 4. IP allowlist
  // =========================================================================

  describe('IP allowlist', () => {
    // When egressIpAllowlist is set, AgentAuthService.checkIp() is called on
    // every verifyBearer(). The supertest server runs on 127.0.0.1 / ::1;
    // neither matches 192.168.1.0/24, so the call must be rejected with 401.

    it('source IP not in egressIpAllowlist → runtime endpoint → 401', async () => {
      const server = app.getHttpServer();

      // Create agent in org B (org A may still have agents from prior tests)
      const { agentId, sessionToken } = await createAndRegisterAgent(
        server, ds, orgBId, adminB.accessToken,
        { name: 'ip-allowlist-agent', egressIpAllowlist: ['192.168.1.0/24'] },
      );

      // The auth cache is keyed on SHA-256(token) with a 60 s TTL. Because
      // this is a fresh token, verifyBearer() will re-scan the DB and call
      // checkIp() — the supertest loopback address (127.0.0.1 / ::1) is not
      // in 192.168.1.0/24 → UnauthorizedException → 401.
      await request(server)
        .get('/agent/stream')
        .set('Authorization', `Bearer ${sessionToken}`)
        .expect(401);

      // Cleanup
      await ds.getRepository(Agent).delete({ agentId, organizationId: orgBId });
    });
  });

  // =========================================================================
  // 5. Delete blocked by flow reference (G8)
  // =========================================================================

  describe('delete blocked by flow reference', () => {
    it('DELETE /agents/:agentId → 409 when a flow references the agent', async () => {
      const server = app.getHttpServer();

      const { agentId } = await createAndRegisterAgent(
        server, ds, orgAId, adminA.accessToken, { name: 'delete-blocked-agent' },
      );

      // Point the seeded flow at this agent
      await ds.getRepository(Flow).update(
        { flowId: fixtureA.flow.flowId },
        { executionTargetAgentId: agentId },
      );

      // Attempt delete → 409
      await request(server)
        .delete(`/organizations/${orgAId}/agents/${agentId}`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .expect(409);

      // Remove the reference, then delete succeeds
      await ds.getRepository(Flow).update(
        { flowId: fixtureA.flow.flowId },
        { executionTargetAgentId: null },
      );

      await request(server)
        .delete(`/organizations/${orgAId}/agents/${agentId}`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .expect(204);
    });
  });

  // =========================================================================
  // 6. Regenerate registration token (G10)
  // =========================================================================

  describe('regenerate registration token', () => {
    it('regenerate OTT → old OTT invalid, new OTT works', async () => {
      const server = app.getHttpServer();

      // Create agent (PENDING_REGISTRATION), capture the original OTT
      const createRes = await request(server)
        .post(`/organizations/${orgAId}/agents`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .send({ name: 'regen-ott-agent' })
        .expect(201);

      const { agentId, registrationToken: oldOtt } = createRes.body as {
        agentId: string;
        registrationToken: string;
      };

      // Regenerate the OTT
      const regenRes = await request(server)
        .post(`/organizations/${orgAId}/agents/${agentId}/regenerate-registration-token`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .expect(200);

      const newOtt = regenRes.body.registrationToken;
      expect(newOtt).toBeDefined();
      expect(newOtt).not.toBe(oldOtt);

      // Old OTT fails (hash no longer matches)
      await request(server)
        .post('/agent/register')
        .send({ agentId, registrationToken: oldOtt })
        .expect(401);

      // New OTT succeeds
      const regRes = await request(server)
        .post('/agent/register')
        .send({ agentId, registrationToken: newOtt })
        .expect(201);

      expect(regRes.body.sessionToken).toBeDefined();

      // Cleanup
      await ds.getRepository(Agent).delete({ agentId, organizationId: orgAId });
    });
  });
});
