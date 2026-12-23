import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { DataSource } from 'typeorm';
import * as bcrypt from 'bcrypt';
import { Agent, AgentStatusENUM, FlowRun, McpServer, Organization, PermissionENUM, RefreshTokenSession, RoleENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, User } from '@kineticflux/shared-dto';
import { AgentRuntimeService } from '../src/agents/services/agentRuntime.service.js';
import { AppModule } from '../src/app.module.js';
import { mountOauth } from '../src/oauth/express/mountOauth.js';
import { OAuthClientService } from '../src/oauth/services/oauthClient.service.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from './helpers/seedFixtures.js';
import { prodValidationPipe } from './helpers/validationPipe.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What still works for the machines and the people of an organization that was deleted. */
describe('a deleted organization (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let seeded: SeededFixture;
  let orgId: string;
  let admin: BootstrappedUser;

  const deleteOrg = (): Promise<unknown> => ds.getRepository(Organization).softDelete({ organizationId: orgId });
  const http = (method: 'get' | 'post', path: string, token: string): request.Test => request(httpServer(app))[method](path).set('Authorization', `Bearer ${token}`);

  beforeAll(async () => {
    app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(prodValidationPipe());
    mountOauth(app);
    await app.init();
    ds = app.get(DataSource);
    seeded = await seedOrgAndFlow(ds);
    orgId = seeded.org.organizationId;
    admin = await bootstrapTestUser(ds, orgId, app.get(JwtService, { strict: false }), [PermissionENUM.AGENT_CREATE, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
  });
  afterEach(() => ds.getRepository(Organization).restore({ organizationId: orgId }));
  afterAll(async () => {
    await ds.getRepository(FlowRun).delete({ organizationId: orgId });
    await ds.getRepository(Agent).delete({ organizationId: orgId });
    await deleteBootstrappedUser(ds, admin);
    await deleteSeededOrg(ds, orgId);
    await app.close();
  });

  it('its MCP client gets no token, and the one it has opens nothing (svc-962-04)', async () => {
    const server = await ds.getRepository(McpServer).save({ organizationId: orgId, name: 'S', slug: 'tools', isEnabled: true, createdBy: seeded.seedUserId } as Partial<McpServer> as McpServer);
    const client = await app.get(OAuthClientService, { strict: false }).mintConfidentialClient({ organizationId: orgId, mcpServerId: server.mcpServerId, clientName: 'machine', createdBy: seeded.seedUserId });
    const token = (): request.Test => request(httpServer(app)).post('/token').auth(client.clientId, client.clientSecret).type('form').send({ grant_type: 'client_credentials' });
    const list = (accessToken: string): request.Test => http('post', `/organizations/${orgId}/mcp/tools`, accessToken).set('Accept', 'application/json, text/event-stream').send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const { access_token } = jsonBody<{ access_token: string }>(await token().expect(200));
    await list(access_token).expect(200);

    await deleteOrg();
    await token().expect(400);
    await list(access_token).expect(403);
  });

  it('its agent is turned away and starts no run (svc-962-04, svc-962-08)', async () => {
    const created = jsonBody<{ agentId: string; registrationToken: string }>(await http('post', `/organizations/${orgId}/agents`, admin.accessToken).send({ name: 'a' }).expect(201));
    const { sessionToken } = jsonBody<{ sessionToken: string }>(await request(httpServer(app)).post('/agent/register').send({ agentId: created.agentId, registrationToken: created.registrationToken }).expect(201));
    const runs = ds.getRepository(FlowRun);
    const queued = async (attempt: number): Promise<string> =>
      (
        await runs.save(
          runs.create({
            organizationId: orgId,
            flowId: seeded.flow.flowId,
            flowVersionId: seeded.flow.publishedVersionId,
            flowSnapshot: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
            triggeredBy: RunTriggerENUM.MANUAL_UI,
            priorityTier: RunPriorityTierENUM.DEFAULT,
            inputs: {},
            enqueuedAt: new Date(),
            status: RunStatusENUM.QUEUED,
            executionTargetAgentId: created.agentId,
            attempt,
          } as Partial<FlowRun>),
        )
      ).flowRunId;
    const ids = [await queued(1), await queued(2)];

    await deleteOrg();
    await http('post', `/agent/runs/${ids[0]}/start`, sessionToken).expect(401);
    // Its token may still be in the cache of a server for a minute.
    const ctx = { agentId: created.agentId, organizationId: orgId, status: AgentStatusENUM.ACTIVE, runsMaxConcurrent: 5 };
    for (const id of ids) await expect(app.get(AgentRuntimeService, { strict: false }).claimStart(id, ctx)).rejects.toMatchObject({ status: 409 });
  });

  it('is not in the profile of its members (svc-962-09)', async () => {
    const orgs = async (): Promise<Array<string | null>> => jsonBody<{ memberships: Array<{ organizationId: string | null }> }>(await http('get', '/auth/profile', admin.accessToken).expect(200)).memberships.map((m) => m.organizationId);
    expect(await orgs()).toContain(orgId);
    await deleteOrg();
    expect(await orgs()).not.toContain(orgId);
  });

  it('a refresh that waits for the end of a right gives a token without it (svc-962-03)', async () => {
    const password = 'Correct-Horse-9-Battery';
    const user = await ds.getRepository(User).save({ emailOrUserName: `${randomUUID()}@e2e.invalid`, name: 'E2E', hashedPassword: await bcrypt.hash(password, 4), isAccountActive: true, userVerified: true, tokenVersion: 0, mustChangePassword: false });
    await ds.query(`INSERT INTO "role_memberships" ("userId", "roleId", "organizationId", "isActive") SELECT $1, "roleId", $2, true FROM "role_memberships" WHERE "userId" = $3 LIMIT 1`, [user.userId, orgId, admin.user.userId]);
    try {
      const signedIn = await request(httpServer(app)).post('/auth/login').send({ emailOrUserName: user.emailOrUserName, password }).expect(200);
      let answer: Promise<request.Response> | undefined;
      await ds.transaction(async (em) => {
        await em.query(`UPDATE "role_memberships" SET "isActive" = false WHERE "userId" = $1`, [user.userId]);
        await em.increment(User, { userId: user.userId }, 'tokenVersion', 1);
        answer = request(httpServer(app))
          .post('/auth/refresh_token')
          .set('Cookie', String(signedIn.headers['set-cookie']).split(';')[0])
          .then((res) => res);
        await sleep(1000); // until the refresh waits for the row of the user
      });
      const { accessToken } = jsonBody<{ accessToken: string }>((await answer)!);
      expect(app.get(JwtService, { strict: false }).decode(accessToken)).toMatchObject({ tokenVersion: 1, userPermissions: [] });
    } finally {
      await ds.getRepository(RefreshTokenSession).delete({ user: { userId: user.userId } });
      await ds.query(`DELETE FROM "role_memberships" WHERE "userId" = $1`, [user.userId]);
      await ds.getRepository(User).delete({ userId: user.userId });
    }
  });
});
