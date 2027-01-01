import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { Flow, type FlowGraph, FlowRun, FlowRunVertexResult, PermissionENUM, Role, RoleENUM, RoleMembership } from '@kineticflux/shared-dto';
import type { Redis } from 'ioredis';
import { AppModule } from '../src/app.module.js';
import { RUN_EVENTS_STREAM_KEY } from '../src/runEvents/runEvents.constants.js';
import { IB_REDIS_CLIENT } from '../src/runEvents/services/runEvents.service.js';
import { bootstrapPlatformUser, bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { deleteSeededOrg, seedOrgAndFlow } from './helpers/seedFixtures.js';

/**
 * A credential written into a flow is for those who may edit the flow (svc-933-05, svc-941-01, 02).
 *
 * Calls EVERY GET route of the running application, not a list of them: a route that is added later
 * and answers with a graph, or with what a step received or gave, is found here.
 */
describe('credentials written into a flow, for people who may not edit it (e2e)', () => {
  const WEBHOOK = 'step-webhook';
  const WHATSAPP = 'step-whatsapp';
  const HTTP = 'step-http';
  const GONE = 'step-gone';
  const TOOL = 'step-tool';
  const LAST = 'the last event';
  /** Where each one is, and the text that no answer may hold. */
  const CREDENTIALS = {
    'apiKey of the webhook': 'hunter2',
    'verifyToken of WhatsApp': 'blue-42x',
    'Authorization header': 'sk_' + 'live_51HqReaderSweep0a1b2c3d4e5f',
    'field that the manifest no longer has': 'old-pw-77z',
    'plain field that the manifest no longer has': 'plain-55d',
    'sample of a run': 'sampletok-31k',
    'plain value in a sample': 'sample-plain-8u',
    'step whose component is gone': 'unk-key-55q',
    'address of the webhook of the flow': 'hook-addr-66r',
    'input of the run': 'in-key-93q',
    'result of the run': 'res-tok-17w',
    'seed output': 'seed-tok-64r',
    'payload into a step': 'pay-in-28e',
    'payload out of a step': 'pay-out-39t',
    'input of a tool': 'tool-in-51m',
    'output of a tool': 'tool-out-62n',
    'error of the run': 'ghp_ReaderSweepRunError0123456789abcdefgh',
    'error of a step': 'ghp_ReaderSweepStepError012345678abcdefgh',
    // In a text (svc-955-01 to 03).
    'headers as JSON text': 'json-head-1a',
    'scheme in headers as JSON text': 'json-auth-2b',
    'headers as lines': 'line-head-3c',
    'JSON text in the inputs of the run': 'json-in-4d',
    'JSON text in the result of the run': 'json-res-5e',
    'JSON text into a step': 'json-into-6f',
    'JSON text out of a step': 'json-out-7g',
    'JSON text in the error of a step': 'json-err-8h',
    'JSON text out of a tool': 'json-tool-9i',
    'error event': 'ghp_ReaderSweepEventError0123456789abcdef',
    'name in an error event': 'event-err-1j',
    'message of a log': 'ghp_ReaderSweepLogMessage0123456789abcdef',
    'name in the data of a log': 'log-meta-2k',
  };
  const graph = (): FlowGraph => ({
    nodes: [
      { id: WEBHOOK, type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'generic.webhook_trigger', apiKey: CREDENTIALS['apiKey of the webhook'], samplePayload: '{"a":1}' } },
      { id: WHATSAPP, type: 'component', position: { x: 0, y: 90 }, data: { componentId: 'whatsapp.whatsapp_messages_trigger', verifyToken: CREDENTIALS['verifyToken of WhatsApp'], eventTypes: ['messages'] } },
      {
        id: HTTP,
        type: 'component',
        position: { x: 90, y: 0 },
        data: {
          componentId: 'kineticflux.http_request',
          url: 'https://zero.example/items',
          headers: [{ key: 'Authorization', value: `Bearer ${CREDENTIALS['Authorization header']}` }],
          password: CREDENTIALS['field that the manifest no longer has'],
          formerField: CREDENTIALS['plain field that the manifest no longer has'],
          __sampleOutputs: [{ label: 'Captured', source: 'CAPTURED_RUN', data: { access_token: CREDENTIALS['sample of a run'], city: CREDENTIALS['plain value in a sample'] } }],
        },
      },
      {
        id: TOOL,
        type: 'component',
        position: { x: 180, y: 0 },
        data: {
          componentId: 'kineticflux.http_request_tool',
          url: 'https://zero.example/tool',
          headers: `{"X-Api-Key": "${CREDENTIALS['headers as JSON text']}", "Authorization": "Token ${CREDENTIALS['scheme in headers as JSON text']}", "Accept": "text/html"}`,
          toolDescription: `Send\nX-Api-Key: ${CREDENTIALS['headers as lines']}\nwith each call.`,
        },
      },
      { id: GONE, type: 'component', position: { x: 90, y: 90 }, data: { componentId: 'old.removed_step', apiKey: CREDENTIALS['step whose component is gone'] } },
    ],
    edges: [{ id: 'e1', source: WEBHOOK, target: HTTP }],
    viewport: { x: 0, y: 0, zoom: 1 },
  });

  let app: INestApplication;
  let ds: DataSource;
  let base: string;
  let orgId: string;
  let ids: Record<string, string>;
  let beforeEvents: string;
  let editor: BootstrappedUser;
  let viewer: BootstrappedUser;
  let nearlyAll: BootstrappedUser;
  let tokenWith: (permissions: PermissionENUM[], everywhere?: PermissionENUM[]) => string;
  let staff: BootstrappedUser;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication({ rawBody: true });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer() as { address(): AddressInfo }).address().port}`;
    ds = module.get(DataSource);
    const jwt = module.get(JwtService);

    const seeded = await seedOrgAndFlow(ds, { flowGraph: graph() });
    orgId = seeded.org.organizationId;
    const flowId = seeded.flow.flowId;
    await ds.getRepository(Flow).update({ flowId, organizationId: orgId }, { webhookUrl: `https://hooks.example.com/${CREDENTIALS['address of the webhook of the flow']}` });
    const all = Object.values(PermissionENUM);
    editor = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_EXECUTE], RoleENUM.ADMIN);
    viewer = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.VIEWER);
    // The helper gives no more than the role has, so the token is signed here.
    nearlyAll = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.OPERATOR);
    const { userId, emailOrUserName, tokenVersion } = nearlyAll.user;
    const permissions = all.filter((p) => p !== PermissionENUM.FLOW_EDIT && p !== PermissionENUM.SUPER_ADMIN_SUPER_ADMIN);
    tokenWith = (granted, everywhere = []) =>
      jwt.sign(
        {
          sub: userId,
          username: emailOrUserName,
          tokenVersion,
          userPermissions: [
            { organizationId: orgId, permissions: granted },
            { organizationId: null, permissions: everywhere },
          ],
        },
        { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '15m' },
      );
    nearlyAll.accessToken = tokenWith(permissions);
    staff = await bootstrapPlatformUser(ds, jwt, all);
    const { roleId } = await ds.getRepository(Role).findOneOrFail({ where: { roleENUM: RoleENUM.PLATFORM_ADMIN } });
    staff.roleMembershipId = (await ds.getRepository(RoleMembership).save(ds.getRepository(RoleMembership).create({ userId: staff.user.userId, organizationId: undefined, roleId, isActive: true }))).roleMembershipId;

    const run = await ds.getRepository(FlowRun).save(
      ds.getRepository(FlowRun).create({
        organizationId: orgId,
        flowId,
        flowVersionId: seeded.flow.publishedVersionId!,
        status: 'FAILED',
        triggeredBy: 'API',
        priorityTier: 'DEFAULT',
        inputs: { apiKey: CREDENTIALS['input of the run'], city: 'Bern', body: JSON.stringify({ token: CREDENTIALS['JSON text in the inputs of the run'] }) },
        flowSnapshot: graph(),
        seedOutputs: { [WEBHOOK]: { payload: { token: CREDENTIALS['seed output'] } } },
        result: {
          outputs: {
            [WEBHOOK]: { payload: { access_token: CREDENTIALS['result of the run'], city: 'Bern' } },
            [HTTP]: { body: { access_token: CREDENTIALS['result of the run'], city: 'Bern' }, text: JSON.stringify({ access_token: CREDENTIALS['JSON text in the result of the run'] }) },
          },
        },
        error: { type: 'Error', message: `refused: ${CREDENTIALS['error of the run']}` },
        startedAt: new Date(),
        finishedAt: new Date(),
      } as never) as unknown as FlowRun,
    );
    await ds.getRepository(FlowRunVertexResult).save(
      [WEBHOOK, HTTP].map((vertexId, i) =>
        ds.getRepository(FlowRunVertexResult).create({
          organizationId: orgId,
          flowRunId: run.flowRunId,
          vertexId,
          componentId: vertexId === HTTP ? 'kineticflux.http_request' : 'generic.webhook_trigger',
          status: 'FAILED',
          eventSeq: String(i + 1),
          inputPayload:
            vertexId === HTTP
              ? { headers: [{ key: 'Authorization', value: CREDENTIALS['payload into a step'] }], url: 'https://zero.example/items', body: JSON.stringify({ password: CREDENTIALS['JSON text into a step'] }) }
              : { apiKey: CREDENTIALS['payload into a step'] },
          outputPayload: { access_token: CREDENTIALS['payload out of a step'], city: 'Bern', text: JSON.stringify({ access_token: CREDENTIALS['JSON text out of a step'] }) },
          error: { errorType: 'Error', code: null, message: `refused: ${CREDENTIALS['error of a step']} for {"apiKey":"${CREDENTIALS['JSON text in the error of a step']}"}`, retryable: false, userMessage: null },
          startedAt: new Date(),
          finishedAt: new Date(),
        } as never),
      ) as unknown as FlowRunVertexResult[],
    );
    // The events of the run: what an agent gave to a tool, and got from it.
    const events = module.get<Redis>(IB_REDIS_CLIENT, { strict: false });
    const block = (b: object) => JSON.stringify({ type: 'vertex-content-block', category: 'content', runId: run.flowRunId, vertexId: HTTP, ts: new Date().toISOString(), block: b });
    const add = (event: string) => events.xadd(RUN_EVENTS_STREAM_KEY, '*', 'event', event);
    beforeEvents = (await add(JSON.stringify({ type: 'log', category: 'content', runId: run.flowRunId, vertexId: HTTP, level: 'info', message: 'first', ts: 1 })))!;
    await add(block({ type: 'tool-use', toolCallId: 't1', toolName: 'call', toolInput: { apiKey: CREDENTIALS['input of a tool'], city: 'Bern' } }));
    await add(block({ type: 'tool-result', toolCallId: 't1', output: { access_token: CREDENTIALS['output of a tool'], city: 'Bern' } }));
    await add(block({ type: 'tool-result', toolCallId: 't2', output: JSON.stringify({ access_token: CREDENTIALS['JSON text out of a tool'] }) }));
    const from = { runId: run.flowRunId, vertexId: HTTP };
    const error = { errorType: 'Error', code: null, message: `refused: ${CREDENTIALS['error event']}, token=${CREDENTIALS['name in an error event']}`, retryable: false, userMessage: null };
    await add(JSON.stringify({ type: 'vertex-failed', category: 'terminal', ...from, ts: new Date().toISOString(), error }));
    await add(JSON.stringify({ type: 'log', category: 'content', ...from, level: 'info', message: `sent ${CREDENTIALS['message of a log']}`, meta: { apiKey: CREDENTIALS['name in the data of a log'], city: 'Bern' }, ts: 2 }));
    await add(JSON.stringify({ type: 'log', category: 'content', ...from, level: 'info', message: LAST, ts: 3 }));
    ids = { orgId, flowId, flowRunId: run.flowRunId, versionId: seeded.flow.publishedVersionId! };
  }, 120_000);

  afterAll(async () => {
    await ds.query('DELETE FROM flow_run_vertex_results WHERE "organizationId" = $1', [orgId]);
    await deleteSeededOrg(ds, orgId);
    for (const who of [editor, viewer, nearlyAll, staff]) await deleteBootstrappedUser(ds, who);
    await app.close();
  });

  /** An answer, or what a stream sent within a moment. That of the run is read to its last event. */
  async function get(who: BootstrappedUser, path: string): Promise<{ status: number; text: string }> {
    const isOfRun = path.endsWith(`/runs/${ids.flowRunId}/events`);
    const leave = new AbortController();
    // A stream sends its head with the first event, which may be a sign of life half a minute later.
    const timer = setTimeout(() => leave.abort(), 10_000);
    const isQuiet = /\/(?:events|stream)$/.test(path) && !isOfRun;
    const quiet = isQuiet ? setTimeout(() => leave.abort(), 1_000) : undefined;
    let status = 0;
    let text = '';
    try {
      const res = await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${who.accessToken}`, 'Last-Event-ID': beforeEvents }, redirect: 'manual', signal: leave.signal });
      status = res.status;
      const reader = res.body?.getReader();
      // nock sends every fetch through a `Request`, whose signal is lost when Node collects garbage
      // while the stream is open: without this the read never ended, now and then, in a full run.
      const stop = (): void => void reader?.cancel().catch(() => undefined);
      leave.signal.addEventListener('abort', stop);
      if (leave.signal.aborted) stop();
      for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
        text += Buffer.from(part.value).toString();
        if (isOfRun && text.includes(LAST)) leave.abort();
      }
    } catch (e) {
      if (!leave.signal.aborted) throw e;
    } finally {
      clearTimeout(timer);
      clearTimeout(quiet);
    }
    if (isOfRun ? status === 200 && !text.includes(LAST) : leave.signal.aborted && !isQuiet) throw new Error(`GET ${path} did not end`);
    return { status, text };
  }

  const getRoutes = (): string[] => {
    const { router } = app.getHttpAdapter().getInstance() as { router: { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> } };
    return [...new Set(router.stack.flatMap(({ route }) => (route?.methods.get ? [route.path] : [])))];
  };
  const pathOf = (route: string, vertexId: string): string => route.replace(/\{?\/?\*[a-z]*\}?/gi, '/x').replace(/:([A-Za-z]+)/g, (_, name: string) => (name === 'vertexId' ? vertexId : (ids[name] ?? randomUUID())));
  const leaksIn = (text: string): string[] => Object.entries(CREDENTIALS).flatMap(([where, value]) => (text.includes(value) ? [where] : []));

  async function sweep(who: BootstrappedUser): Promise<{ leaks: string[]; answered: string[] }> {
    const leaks: string[] = [];
    const answered: string[] = [];
    for (const route of getRoutes()) {
      for (const vertexId of route.includes(':vertexId') ? [WEBHOOK, WHATSAPP, HTTP, TOOL, GONE] : ['']) {
        const { status, text } = await get(who, pathOf(route, vertexId));
        if (status === 200) answered.push(route);
        const found = leaksIn(text);
        if (found.length > 0) leaks.push(`GET ${route} ${vertexId}: ${found.join(', ')}`);
      }
    }
    return { leaks, answered };
  }

  async function send(who: BootstrappedUser, method: string, path: string, body: object = {}): Promise<{ status: number; text: string }> {
    const res = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${who.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, text: await res.text() };
  }

  /** The routes that hold them: a sweep that did not reach these proves nothing. */
  const CARRIERS = [
    '/organizations/:orgId/flows/:flowId',
    '/organizations/:orgId/flows/:flowId/versions/:versionId',
    '/organizations/:orgId/runs/:flowRunId',
    '/organizations/:orgId/runs/:flowRunId/vertices/:vertexId/input',
    '/organizations/:orgId/runs/:flowRunId/vertices/:vertexId/output',
    '/organizations/:orgId/runs/:flowRunId/vertex-results',
    '/organizations/:orgId/runs/:flowRunId/vertex-results/:vertexId/payload',
    '/organizations/:orgId/runs/:flowRunId/events',
  ];

  it('no GET route shows one to a viewer', async () => {
    const { leaks, answered } = await sweep(viewer);
    expect(answered).toEqual(expect.arrayContaining(CARRIERS));
    expect(leaks).toEqual([]);
  }, 180_000);

  it('no GET route shows one to a member who may do everything but edit', async () => {
    const { leaks, answered } = await sweep(nearlyAll);
    expect(answered).toEqual(expect.arrayContaining(CARRIERS));
    expect(leaks).toEqual([]);
  }, 180_000);

  it('they are still there for an editor, and the rest of an answer is there for a viewer', async () => {
    const run = `/organizations/${orgId}/runs/${ids.flowRunId}`;
    const inEditorsAnswers = (await Promise.all([`/organizations/${orgId}/flows/${ids.flowId}`, run, `${run}/vertices/${HTTP}/input`, `${run}/vertex-results/${HTTP}/payload`].map((path) => get(editor, path)))).map(({ text }) => leaksIn(text));
    expect(inEditorsAnswers[0]).toHaveLength(12);
    expect(inEditorsAnswers[1]).toHaveLength(17);
    expect(inEditorsAnswers[2]).toEqual(['Authorization header', 'field that the manifest no longer has', 'plain field that the manifest no longer has', 'sample of a run', 'plain value in a sample']);
    expect(inEditorsAnswers[3]).toEqual(['payload into a step', 'payload out of a step', 'JSON text into a step', 'JSON text out of a step']);

    const shown = JSON.parse((await get(viewer, run)).text) as FlowRun & { error: { message: string } };
    expect(shown.inputs).toEqual({ apiKey: '[REDACTED]', city: 'Bern', body: '{"token":"[REDACTED]"}' });
    expect(shown.flowSnapshot.nodes[3].data).toEqual({
      componentId: 'kineticflux.http_request_tool',
      url: 'https://zero.example/tool',
      headers: '{"X-Api-Key": "[REDACTED]", "Authorization": "[REDACTED]", "Accept": "text/html"}',
      toolDescription: 'Send\nX-Api-Key: [REDACTED]\nwith each call.',
    });
    const { text } = await get(viewer, `${run}/events`);
    expect(text).toContain('"message":"refused: [REDACTED], token=[REDACTED]"');
    expect(text).toContain('"message":"sent [REDACTED]","meta":{"apiKey":"[REDACTED]","city":"Bern"}');
    expect(shown.error.message).toBe('refused: [REDACTED]');
    expect(shown.flowSnapshot.nodes[2]).toEqual({
      ...graph().nodes[2],
      data: {
        componentId: 'kineticflux.http_request',
        url: 'https://zero.example/items',
        headers: [{ key: 'Authorization', value: '[REDACTED]' }],
        password: '[REDACTED]',
        formerField: '[REDACTED]',
        __sampleOutputs: [{ label: 'Captured', source: 'CAPTURED_RUN', data: '[REDACTED]' }],
      },
    });
    expect(JSON.parse((await get(viewer, `${run}/vertices/${HTTP}/input`)).text)).toMatchObject({ input: { url: 'https://zero.example/items', headers: [{ key: 'Authorization', value: '[REDACTED]' }] } });
    expect(JSON.parse((await get(viewer, `${run}/vertex-results/${HTTP}/payload`)).text)).toMatchObject({ inputPayload: { url: 'https://zero.example/items' }, outputPayload: { access_token: '[REDACTED]', city: 'Bern' } });
  });

  it('a run that such a member starts again has the real values, and its answer has not', async () => {
    const again = await send(nearlyAll, 'POST', `/organizations/${orgId}/runs/${ids.flowRunId}/rerun`);
    expect(again.status).toBeLessThan(300);
    expect(leaksIn(again.text)).toEqual([]);
    const { flowRunId } = JSON.parse(again.text) as FlowRun;
    const [stored] = await ds.query<Array<{ inputs: unknown; flowSnapshot: FlowGraph }>>('SELECT inputs, "flowSnapshot" FROM flow_runs WHERE "flowRunId" = $1', [flowRunId]);
    expect(stored.inputs).toEqual({ apiKey: CREDENTIALS['input of the run'], city: 'Bern', body: JSON.stringify({ token: CREDENTIALS['JSON text in the inputs of the run'] }) });
    expect(stored.flowSnapshot.nodes).toEqual(graph().nodes);
  });

  it('a template that such a member makes of the flow holds none', async () => {
    const made = await send(nearlyAll, 'POST', `/organizations/${orgId}/templates`, { sourceFlowId: ids.flowId, name: 'T', scope: 'ORG', organizationId: orgId });
    expect(made.status).toBe(201);
    const { templateId } = JSON.parse(made.text) as { templateId: string };
    const [{ stored }] = await ds.query<Array<{ stored: string }>>('SELECT nodes::text stored FROM templates WHERE "templateId" = $1', [templateId]);
    const shown = await get(viewer, `/templates/${templateId}`);
    // The route has no organization in it, so it asks for the permission everywhere.
    const maintainer = { ...nearlyAll, accessToken: tokenWith([PermissionENUM.FLOW_READ, PermissionENUM.MEMBERSHIP_MANAGE], [PermissionENUM.TEMPLATE_EDIT]) };
    const again = await send(maintainer, 'PUT', `/templates/${templateId}`, { sourceFlowId: ids.flowId, name: 'T', lockVersion: (JSON.parse(made.text) as { lockVersion: number }).lockVersion });
    await ds.query('DELETE FROM templates WHERE "templateId" = $1', [templateId]);
    expect(stored).toContain('https://zero.example/items');
    expect(shown.status).toBe(200);
    expect(again.status).toBe(200);
    for (const text of [made.text, stored, shown.text, again.text]) expect(leaksIn(text)).toEqual([]);
    // A copy of the flow itself is for editors.
    expect((await send(nearlyAll, 'POST', `/organizations/${orgId}/flows/${ids.flowId}/duplicate`, {})).status).toBe(403);
    // Nobody named a field in the request. The answer says what was left out (svc-948-01).
    expect((JSON.parse(made.text) as { blankedFields: unknown }).blankedFields).toEqual([
      { nodeId: WEBHOOK, fieldName: 'apiKey' },
      { nodeId: WHATSAPP, fieldName: 'verifyToken' },
      { nodeId: HTTP, fieldName: 'headers' },
      { nodeId: HTTP, fieldName: 'password' },
      { nodeId: HTTP, fieldName: 'formerField' },
      { nodeId: HTTP, fieldName: '__sampleOutputs' },
      { nodeId: TOOL, fieldName: 'headers' },
      { nodeId: TOOL, fieldName: 'toolDescription' },
      { nodeId: GONE, fieldName: 'apiKey' },
    ]);
  });

  it('somebody who may edit the flow is shown each of its fields, and decides about the ordinary ones of a template', async () => {
    const maker = { ...nearlyAll, accessToken: tokenWith(Object.values(PermissionENUM).filter((p) => p !== PermissionENUM.SUPER_ADMIN_SUPER_ADMIN)) };
    const made = await send(maker, 'POST', `/organizations/${orgId}/templates`, { sourceFlowId: ids.flowId, name: 'T2', scope: 'ORG', organizationId: orgId });
    expect(made.status).toBe(201);
    const { templateId, blankedFields } = JSON.parse(made.text) as { templateId: string; blankedFields: Array<{ fieldName: string }> };
    await ds.query('DELETE FROM templates WHERE "templateId" = $1', [templateId]);
    expect(leaksIn(made.text)).toEqual(['plain field that the manifest no longer has']);
    expect(blankedFields.map((f) => f.fieldName)).not.toContain('formerField');
  });

  it('no GET route of the platform shows one to the staff', async () => {
    const leaks: string[] = [];
    const answered: string[] = [];
    for (const route of getRoutes().filter((r) => !r.includes(':orgId/') || r.startsWith('/platform'))) {
      const { status, text } = await get(staff, pathOf(route, HTTP));
      if (status === 200) answered.push(route);
      if (leaksIn(text).length > 0) leaks.push(`GET ${route}: ${leaksIn(text).join(', ')}`);
    }
    expect(answered).toEqual(expect.arrayContaining(['/platform/flows/:orgId/:flowId', '/platform/runs/:flowRunId']));
    expect(leaks).toEqual([]);
  }, 180_000);
});
