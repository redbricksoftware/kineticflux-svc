import type { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { Agent, AgentStatusENUM, FlowRun, McpServer, Organization, PermissionENUM, RoleENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { AgentRuntimeService } from '../src/agents/services/agentRuntime.service.js';
import { AppModule } from '../src/app.module.js';
import { mountOauth } from '../src/oauth/express/mountOauth.js';
import { OAuthClientService } from '../src/oauth/services/oauthClient.service.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from './helpers/seedFixtures.js';
import { prodValidationPipe } from './helpers/validationPipe.js';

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
});
