import { Controller, Get, Injectable, Post } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import express from 'express';
import request from 'supertest';
import type { IncomingMessage } from 'node:http';
import { randomUUID } from 'node:crypto';
import { AgentStatusENUM, type FlowGraph, FlowRun, Organization, PermissionENUM, RoleENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, SignatureStrategyENUM, Template, Trigger, TriggerKindENUM, WebhookDelivery } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { AgentRuntimeService } from '../src/agents/services/agentRuntime.service.js';
import { BudgetGate } from '../src/budget/services/budgetGate.service.js';
import { runFlowTool } from '../src/assist/tools/run/run-flow.tool.js';
import { RunsEnqueueService } from '../src/runs/services/runsEnqueue.service.js';
import { SchedulePollerService } from '../src/triggers/services/schedulePoller.service.js';
import { TriggerPollScheduler } from '../src/triggers/services/triggerPollScheduler.service.js';
import { TriggerStreamRuntime } from '../src/triggers/services/triggerStreamRuntime.service.js';
import { signHmacSha256 } from '@kineticflux/shared-dto/crypto';
import { collectRoutes, isGiven, type RouteEntry } from '../test-support/routeTable.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';
import { prodValidationPipe } from './helpers/validationPipe.js';

jest.setTimeout(120_000);

const GRAPH: FlowGraph = {
  nodes: [
    { id: 'hook', type: 'trigger', position: { x: 0, y: 0 }, data: {} },
    { id: 'v1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'echo' } },
  ],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};

/** There is no token-svc here, and this is not about credits. */
const CREDITS_LEFT = { assertCreditsAvailable: () => Promise.resolve() };

/** svc-073-03, ruling D11: a suspended organization starts no runs; everything else keeps working. */
describe('a suspended organization (e2e)', () => {
  let app: NestExpressApplication;
  let ds: DataSource;
  let seeded: SeededFixture;
  let orgId: string;
  let flowId: string;
  let user: BootstrappedUser;
  /** TEMPLATE_EDIT is a platform role's permission. */
  let templateEditor: BootstrappedUser;
  let templateId: string;
  let finishedRunId: string;
  const agentId = randomUUID();

  const setActive = (isActive: boolean): Promise<unknown> => ds.getRepository(Organization).update({ organizationId: orgId }, { isActive });
  const runCount = (): Promise<number> => ds.getRepository(FlowRun).countBy({ organizationId: orgId });
  const http = (method: 'get' | 'post', path: string, as = user): request.Test => request(httpServer(app))[method](path).set('Authorization', `Bearer ${as.accessToken}`);

  async function seedRun(over: Partial<FlowRun>): Promise<string> {
    const repo = ds.getRepository(FlowRun);
    const run = await repo.save(
      repo.create({
        organizationId: orgId,
        flowId,
        flowVersionId: seeded.flow.publishedVersionId,
        flowSnapshot: GRAPH,
        triggeredBy: RunTriggerENUM.MANUAL_UI,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        inputs: {},
        enqueuedAt: new Date(),
        ...over,
      } as Partial<FlowRun>),
    );
    return run.flowRunId;
  }

  async function seedTrigger(kind: TriggerKindENUM, over: Partial<Trigger> = {}): Promise<Trigger> {
    const repo = ds.getRepository(Trigger);
    // One live trigger per vertex.
    await repo.delete({ organizationId: orgId });
    return repo.save(repo.create({ organizationId: orgId, flowId, vertexId: 'hook', kind, name: kind, enabled: true, config: { vendor: 'suspended', componentName: 'Fake' }, ...over } as Partial<Trigger>));
  }

  beforeAll(async () => {
    app = (
      await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(BudgetGate)
        .useValue(CREDITS_LEFT)
        .compile()
    ).createNestApplication<NestExpressApplication>();
    // As in main.ts: the signature check needs the bytes that were sent.
    app.use(express.json({ verify: (req: IncomingMessage & { rawBody?: Buffer }, _res, buf) => void (req.rawBody = Buffer.from(buf)) }));
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    ds = app.get(DataSource);
    seeded = await seedOrgAndFlow(ds, { flowGraph: GRAPH });
    orgId = seeded.org.organizationId;
    flowId = seeded.flow.flowId;
    user = await bootstrapTestUser(ds, orgId, app.get(JwtService, { strict: false }), [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_EDIT, PermissionENUM.ORGANIZATION_READ, PermissionENUM.BILLING_MANAGE], RoleENUM.OWNER);
    templateEditor = await bootstrapTestUser(ds, orgId, app.get(JwtService, { strict: false }), [PermissionENUM.TEMPLATE_EDIT, PermissionENUM.FLOW_EXECUTE], RoleENUM.PLATFORM_ADMIN);
    finishedRunId = await seedRun({ status: RunStatusENUM.FAILED, finishedAt: new Date() });
    const templates = ds.getRepository(Template);
    const template = await templates.save(templates.create({ organizationId: orgId, name: 'T', description: 'T', scope: 'ORG', nodes: GRAPH.nodes, edges: GRAPH.edges, createdByUserId: seeded.seedUserId } as unknown as Partial<Template>));
    templateId = template.templateId;
  });

  beforeEach(async () => {
    await ds.getRepository(Trigger).update({ organizationId: orgId }, { enabled: false });
    await setActive(false);
  });

  afterAll(async () => {
    await ds.getRepository(Template).delete({ templateId });
    await ds.getRepository(WebhookDelivery).delete({ organizationId: orgId });
    await ds.getRepository(FlowRun).delete({ organizationId: orgId });
    await ds.getRepository(Trigger).delete({ organizationId: orgId });
    for (const u of [user, templateEditor]) if (u) await deleteBootstrappedUser(ds, u);
    await deleteSeededOrg(ds, orgId);
    await app?.close();
  });

  /** Every route that starts a run, and the ones that look like it but do not. A new one must be sorted into either. */
  const STARTS: Record<string, () => { path: string; body: object }> = {
    '/organizations/:orgId/flows/:flowId/runs': () => ({ path: `/organizations/${orgId}/flows/${flowId}/runs`, body: {} }),
    '/organizations/:orgId/flows/:flowId/runs/partial': () => ({ path: `/organizations/${orgId}/flows/${flowId}/runs/partial`, body: { targetVertexId: 'v1' } }),
    '/organizations/:orgId/flows/:flowId/vertices/:vertexId/runs': () => ({ path: `/organizations/${orgId}/flows/${flowId}/vertices/v1/runs`, body: { inputs: {} } }),
    '/organizations/:orgId/runs/:flowRunId/rerun': () => ({ path: `/organizations/${orgId}/runs/${finishedRunId}/rerun`, body: {} }),
    '/organizations/:orgId/flows/test-run': () => ({ path: `/organizations/${orgId}/flows/test-run`, body: { templateId, graph: { nodes: GRAPH.nodes, edges: [] } } }),
  };
  /** These answer 200 with a reason per run. */
  const STARTS_MANY = ['/organizations/:orgId/runs/rerun-bulk', '/organizations/:orgId/runs/flows/:flowId/rerun-failed'];
  /** Called by machines, or a tool among others: all of them start a run through RunsEnqueueService, which refuses. */
  const STARTS_FOR_OTHERS = ['/organizations/:orgId/assist/messages', '/organizations/:orgId/mcp/:slug', '/triggers/github/events/:triggerId', '/triggers/slack/events/:triggerId', '/triggers/zendesk/events/:triggerId', '/webhooks/:flowId/:triggerId'];
  const STARTS_NONE = [
    'DELETE /organizations/:orgId/assist/conversations/:conversationId',
    // Given it through TriggerPollScheduler, of which they use only the schedule in Redis. A poll asks for the organization itself.
    'DELETE /organizations/:orgId/flows/:flowId',
    'DELETE /organizations/:orgId/flows/:flowId/triggers/:triggerId',
    'GET /organizations/:orgId/flows',
    'GET /organizations/:orgId/flows/:flowId',
    'GET /organizations/:orgId/flows/:flowId/interface',
    'GET /organizations/:orgId/flows/:flowId/triggers',
    'GET /organizations/:orgId/flows/:flowId/triggers/:triggerId',
    'GET /organizations/:orgId/flows/:flowId/triggers/:triggerId/deliveries',
    'GET /organizations/:orgId/flows/:flowId/triggers/:triggerId/handshakes',
    'GET /organizations/:orgId/flows/:flowId/versions',
    'GET /organizations/:orgId/flows/:flowId/versions/:versionId',
    'DELETE /organizations/:orgId/flows/:flowId/ephemeral',
    'GET /organizations/:orgId/assist/conversations',
    'GET /organizations/:orgId/assist/conversations/:conversationId',
    'GET /organizations/:orgId/flows/:flowId/assist/conversation',
    'GET /organizations/:orgId/flows/:flowId/assist/undo',
    'GET /organizations/:orgId/mcp/:slug', // opens the answer stream; a tool call is a POST
    'GET /organizations/:orgId/runs',
    'GET /organizations/:orgId/runs/:flowRunId',
    'GET /organizations/:orgId/runs/:flowRunId/chain',
    'GET /organizations/:orgId/runs/flow-filter-options',
    'GET /webhooks/:flowId/:triggerId', // a vendor's verification handshake
    '/admin/pro-service-quotes/settings/test-webhook',
    '/admin/metering/dropped-usage/:id/replay',
    '/admin/organizations/:orgId/flows/:flowId/restore',
    '/admin/token-svc/orgs/:id/billing-export/run',
    // These three only pass a request on to token-svc.
    '/admin/token-svc/billing-submissions/:id/replay',
    '/admin/token-svc/orgs/:id/webhooks/deliveries/:deliveryId/replay',
    '/admin/token-svc/orgs/:id/webhooks/test',
    '/organizations/:orgId/flows',
    '/organizations/:orgId/flows/:flowId',
    '/organizations/:orgId/flows/:flowId/assist/greet',
    '/organizations/:orgId/flows/:flowId/assist/messages', // its tools go through RunsEnqueueService, see below
    '/organizations/:orgId/flows/:flowId/assist/reset',
    '/organizations/:orgId/flows/:flowId/assist/secrets/from-form',
    '/organizations/:orgId/flows/:flowId/assist/undo',
    '/organizations/:orgId/flows/:flowId/component-assist/stream',
    '/organizations/:orgId/flows/:flowId/component-upgrade', // a preview, which saves nothing
    '/organizations/:orgId/flows/:flowId/cost-estimate',
    '/organizations/:orgId/flows/:flowId/disable',
    '/organizations/:orgId/flows/:flowId/duplicate',
    '/organizations/:orgId/flows/:flowId/enable',
    '/organizations/:orgId/flows/:flowId/lock',
    '/organizations/:orgId/flows/:flowId/pro-service-quotes',
    '/organizations/:orgId/flows/:flowId/pro-service-quotes/preview',
    '/organizations/:orgId/flows/:flowId/publish',
    '/organizations/:orgId/flows/:flowId/revert/:flowVersionId',
    '/organizations/:orgId/flows/:flowId/runs/partial/preview',
    '/organizations/:orgId/flows/:flowId/todos',
    '/organizations/:orgId/flows/:flowId/todos/:flowTodoItemId',
    '/organizations/:orgId/flows/:flowId/triggers',
    '/organizations/:orgId/flows/:flowId/triggers/:triggerId',
    '/organizations/:orgId/flows/:flowId/triggers/:triggerId/signing-secret',
    '/organizations/:orgId/flows/:flowId/triggers/by-vertex/:vertexId/rotate',
    '/organizations/:orgId/flows/:flowId/unlock',
    '/organizations/:orgId/mcp-servers/:id/flows/:flowId',
    '/organizations/:orgId/runs/:flowRunId/cancel',
  ];
  /**
   * Every route, a GET too, whose controller is given RunsEnqueueService, which is
   * where runs are created. And by name, should one go round that service: every
   * write under a flow or a run, and anything called like a start (a connector's
   * `/oauth/start` begins a sign-in). `/agent` and `/internal` are machines working
   * on runs that exist.
   */
  const mayStartARun = ({ method, path, controller }: RouteEntry): boolean => {
    if (/^\/(agent|internal)\//.test(path)) return false;
    if (isGiven(controller, RunsEnqueueService)) return true;
    const write = !['GET', 'HEAD', 'OPTIONS', 'DELETE'].includes(method);
    return (write && /\/(flows|runs?)(\/|$)/.test(path)) || (/\/(rerun[^/]*|test|test-[^/]*|execut[^/]*|start|run|trigger|invoke|launch|fire|replay|retry)(\/|$)/.test(path) && !path.endsWith('/oauth/start'));
  };
  const nameOf = ({ method, path }: RouteEntry): string => (['GET', 'DELETE'].includes(method) ? `${method} ${path}` : path);

  it('knows every route that could start a run', async () => {
    const found = new Set((await collectRoutes(AppModule)).filter(mayStartARun).map(nameOf));
    const known = [...Object.keys(STARTS), ...STARTS_MANY, ...STARTS_FOR_OTHERS, ...STARTS_NONE];
    expect([...found].sort()).toEqual([...known].sort());
  });

  it('would find a start by any name, a GET too, even two services away from the queue', async () => {
    @Injectable()
    class Helper {
      constructor(readonly runs: RunsEnqueueService) {}
    }
    @Controller()
    class Hidden {
      constructor(readonly helper: Helper) {}
      @Get('surprise/:id')
      surprise(): void {}
      @Post('chat/:id')
      chat(): void {}
    }
    @Controller()
    class ByName {
      @Get(['flows/:id/run', 'templates/:id/launch'])
      get(): void {}
      @Post(['triggers/:id/test', 'chat/:id/start', 'flows/:id/execute', 'organizations/:orgId/flows/:flowId/go'])
      post(): void {}
    }
    class HiddenModule {}
    Reflect.defineMetadata('controllers', [Hidden, ByName], HiddenModule);
    const hidden = await collectRoutes(HiddenModule);
    expect(hidden).toHaveLength(8);
    expect(hidden.filter((r) => !mayStartARun(r)).map(nameOf)).toEqual([]);
  });

  it.each(Object.keys(STARTS))('POST %s is refused with a clear message', async (route) => {
    const before = await runCount();
    const { path, body } = STARTS[route]();
    const res = await http('post', path, route.endsWith('test-run') ? templateEditor : user)
      .send(body)
      .expect(409);
    expect(jsonBody<{ code: string; message: string }>(res)).toMatchObject({ code: 'ORG_SUSPENDED', message: expect.stringMatching(/suspended/) as string });
    expect(await runCount()).toBe(before);
  });

  it.each([...Object.keys(STARTS), ...STARTS_MANY])('POST %s starts nothing in a deleted organization (svc-980-02)', async (route) => {
    await setActive(true);
    await ds.getRepository(Organization).softDelete({ organizationId: orgId });
    try {
      const before = await runCount();
      const { path, body } = STARTS[route]?.() ?? { path: route.replace(':orgId', orgId).replace(':flowId', flowId), body: route.endsWith('bulk') ? { flowRunIds: [finishedRunId] } : {} };
      const res = await http('post', path, route.endsWith('test-run') ? templateEditor : user).send(body);
      if (route.endsWith('test-run')) expect([res.status, res.body]).toEqual([409, expect.objectContaining({ code: 'ORG_NOT_FOUND' })]);
      expect(res.status).toBeLessThan(500);
      expect(await runCount()).toBe(before);
    } finally {
      await ds.getRepository(Organization).restore({ organizationId: orgId });
    }
  });

  it.each(STARTS_MANY)('POST %s starts nothing and says why', async (route) => {
    const before = await runCount();
    const res = await http('post', route.replace(':orgId', orgId).replace(':flowId', flowId)).send(route.endsWith('bulk') ? { flowRunIds: [finishedRunId] } : {});
    expect(JSON.stringify(res.body)).toMatch(/suspended/);
    expect(await runCount()).toBe(before);
  });

  it('the assistant and MCP tools get the same refusal', async () => {
    const services = { runsEnqueue: app.get(RunsEnqueueService, { strict: false }) };
    const ctx = { organizationId: orgId, flowId, actorUserId: user.user.userId, services } as unknown as Parameters<typeof runFlowTool.handler>[1];
    await expect(Promise.resolve().then(() => runFlowTool.handler({ mode: 'prod' } as never, ctx))).rejects.toMatchObject({ response: { code: 'ORG_SUSPENDED' } });
  });

  it('a webhook is refused, and accepted again once the organization is active', async () => {
    const created = await http('post', `/organizations/${orgId}/flows/${flowId}/triggers`)
      .send({
        vertexId: 'hook',
        kind: TriggerKindENUM.WEBHOOK,
        name: 'hook',
        config: { signatureStrategy: SignatureStrategyENUM.HMAC_SHA256, signatureHeader: 'X-Kf-Signature', timestampHeader: null, replayWindowSeconds: 300, maxBodyBytes: 1_048_576, vendor: 'generic' },
      })
      .expect(201);
    const { triggerId, signingSecret } = jsonBody<{ triggerId: string; signingSecret: string }>(created);
    const body = JSON.stringify({ hello: 'suspended' });
    const send = (): request.Test =>
      request(httpServer(app))
        .post(`/webhooks/${flowId}/${triggerId}`)
        .set('Content-Type', 'application/json')
        .set('X-Kf-Signature', signHmacSha256({ secret: signingSecret, body: Buffer.from(body) }))
        .send(body);
    const before = await runCount();
    const refused = await send().expect(409);
    expect(jsonBody<{ code: string }>(refused).code).toBe('ORG_SUSPENDED');
    expect(await runCount()).toBe(before);

    // The refusal must not have used the delivery up.
    await setActive(true);
    await send().expect(202);
  });

  it('a schedule tick is skipped', async () => {
    const trigger = await seedTrigger(TriggerKindENUM.SCHEDULE, { config: { cron: '* * * * *', timezone: 'UTC' }, nextFireAt: new Date(Date.now() - 1000) });
    const before = await runCount();
    await app.get(SchedulePollerService, { strict: false }).runOnce();
    expect(await runCount()).toBe(before);
    const after = await ds.getRepository(Trigger).findOneByOrFail({ triggerId: trigger.triggerId, organizationId: orgId });
    expect(after.nextFireAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it('a poll does not take messages it could not run, and resumes afterwards', async () => {
    const scheduler = app.get(TriggerPollScheduler, { strict: false });
    const poll = jest.fn().mockResolvedValue({ messages: [] });
    scheduler.registerPollFunction('suspended', 'Fake', poll);
    const { triggerId } = await seedTrigger(TriggerKindENUM.POLLING);
    await scheduler.executePoll(triggerId, orgId);
    expect(poll).not.toHaveBeenCalled();
    await setActive(true);
    await scheduler.executePoll(triggerId, orgId);
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it('a stream consumer stops while suspended and starts again afterwards', async () => {
    const runtime = app.get(TriggerStreamRuntime, { strict: false });
    const stop = jest.fn().mockResolvedValue(undefined);
    const start = jest.fn().mockResolvedValue({ stop, done: new Promise<void>(() => undefined) });
    runtime.registerStreamFunction('suspended', 'Fake', start);
    await seedTrigger(TriggerKindENUM.STREAMING);
    await runtime.reconcile();
    expect(start).not.toHaveBeenCalled();
    await setActive(true);
    await runtime.reconcile();
    expect(start).toHaveBeenCalledTimes(1);
    await setActive(false);
    await runtime.reconcile();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('an agent cannot claim a run that has not started, but finishes the ones it began', async () => {
    const agents = app.get(AgentRuntimeService, { strict: false });
    const ctx = { agentId, organizationId: orgId, status: AgentStatusENUM.ACTIVE, runsMaxConcurrent: 5 };
    await ds.query(`INSERT INTO "agents" ("agentId", "organizationId", "name", "status") VALUES ($1, $2, 'suspended-agent', $3)`, [agentId, orgId, AgentStatusENUM.ACTIVE]);
    const target = { executionTargetAgentId: agentId };
    const fresh = await seedRun({ ...target, status: RunStatusENUM.QUEUED });
    const retry = await seedRun({ ...target, status: RunStatusENUM.QUEUED, attempt: 2 });
    const running = await seedRun({ ...target, status: RunStatusENUM.RUNNING, startedAt: new Date(), workerId: `agent:${agentId}` });

    expect((await agents.listAssignedRuns(ctx)).items.map((i) => i.flowRunId)).toEqual([retry]);
    await expect(agents.claimStart(fresh, ctx)).rejects.toMatchObject({ response: { code: 'ORG_SUSPENDED' } });
    await agents.claimStart(retry, ctx);
    await agents.heartbeat(running, ctx);
    await agents.applyTerminal(running, ctx, { status: RunStatusENUM.SUCCEEDED, result: {} } as never);
    expect((await ds.getRepository(FlowRun).findOneByOrFail({ flowRunId: running, organizationId: orgId })).status).toBe(RunStatusENUM.SUCCEEDED);

    await setActive(true);
    await agents.claimStart(fresh, ctx);
  });

  it('members can still look around', async () => {
    await http('get', `/organizations/${orgId}`).expect(200);
    await http('get', `/organizations/${orgId}/flows`).expect(200);
    await http('get', `/organizations/${orgId}/runs`).expect(200);
  });
});
