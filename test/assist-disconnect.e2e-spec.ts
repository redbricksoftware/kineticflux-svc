import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { AssistMessageRoleENUM, Connector, ConnectorAuthTypeENUM, ConnectorInstance, ConnectorInstanceUsage, Flow, type FlowGraph, FlowRun, PermissionENUM, RoleENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { AssistConfigService } from '../src/assist-config/services/assist-config.service.js';
import { AssistMessage } from '../src/assist/entities/assist-message.entity.js';
import { AssistTurnLease } from '../src/assist/entities/assist-turn-lease.entity.js';
import type { LlmProvider, LlmStreamEvent } from '../src/assist/llm/types.js';
import { ConnectorInstanceService } from '../src/connectors/services/connectorInstance.service.js';
import { AssistService } from '../src/assist/services/assist.service.js';
import { AssistTurnLock, TURN_LEASE_MS } from '../src/assist/services/assist-turn-lock.service.js';
import { AssistUndoService } from '../src/assist/services/assist-undo.service.js';
import type { AssistUsageInput } from '../src/assist/usage/assistUsageRecorder.service.js';
import { AssistUsageRecorder } from '../src/assist/usage/assistUsageRecorder.service.js';
import { ComponentAssistService } from '../src/component-assist/services/component-assist.service.js';
import { FlowService } from '../src/flows/services/flow.service.js';
import { RunsEnqueueService } from '../src/runs/services/runsEnqueue.service.js';
import { SecretRefService } from '../src/secretRefs/services/secretRef.service.js';
import { VaultClient } from '../src/secretRefs/services/vault.client.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { deleteSeededOrg, seedOrgAndFlow } from './helpers/seedFixtures.js';

/**
 * Stop, or leaving the page, ends a turn (svc-010-01, svc-011-01, svc-909-02).
 *
 * Over real sockets, through a proxy with two servers behind it: the sign of a client
 * that went away is the close of the response, and only a real server gives it as in production.
 */

const usage = (inputTokens: number, outputTokens: number): LlmStreamEvent => ({ type: 'usage', usage: { inputTokens, outputTokens, cacheReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0 } });
const set = (fieldName: string, value: string): LlmStreamEvent => ({ type: 'tool-call', id: `toolu_${randomUUID()}`, name: 'set_field_value', input: { vertexId: STEP, fieldName, value } });
const calls = (...tools: LlmStreamEvent[]): LlmStreamEvent[] => [...tools, usage(100, 5), { type: 'stop', reason: 'complete' }];
const says = (text: string): LlmStreamEvent[] => calls({ type: 'text-delta', text });
const publishCall = [{ type: 'tool-call', id: 'toolu_publish', name: 'publish_flow', input: {} }, usage(100, 5), { type: 'stop', reason: 'complete' }] as LlmStreamEvent[];

/** A model that says one word and then thinks until it is told to stop. */
class SlowModel implements LlmProvider {
  calls = 0;
  /** What the turns asked, as text. */
  readonly asked: string[] = [];
  stopped = 0;
  /** Whether the vendor says what a stopped answer used. Anthropic does so for the input, OpenAI not at all. */
  reports = true;
  /** Nobody answers at its address. */
  down = false;
  /** What the next requests answer at once. */
  readonly scripts: LlmStreamEvent[][] = [];

  async *streamTurn(req: unknown, signal: AbortSignal): AsyncIterable<LlmStreamEvent> {
    this.calls++;
    this.asked.push(JSON.stringify(req));
    if (this.down) throw new Error('connect ECONNREFUSED 127.0.0.1:9');
    const script = this.scripts.shift();
    if (script) {
      yield* script;
      return;
    }
    yield { type: 'text-delta', text: 'Working' };
    await new Promise((_resolve, reject) => {
      const stop = () => {
        this.stopped++;
        reject(new Error('Request was aborted.'));
      };
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    }).catch((e: Error) => e);
    if (this.reports) yield usage(100, 1);
    throw new Error('Request was aborted.');
  }

  complete(): Promise<never> {
    return Promise.reject(new Error('not used'));
  }
}

const STEP = randomUUID();
/** Without a connection an HTTP step cannot run, so a flow with it cannot be published. */
const CONNECTION = randomUUID();
const GRAPH: FlowGraph = {
  nodes: [
    { id: 'start', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'generic.manual_trigger' } },
    { id: STEP, type: 'component', position: { x: 200, y: 0 }, data: { componentId: 'kineticflux.http_request', url: 'https://example.com', connectorInstanceId: CONNECTION } },
  ],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};

async function until(what: string, done: () => boolean | Promise<boolean>, ms = 8_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('A client that goes away ends its Assist turn (e2e)', () => {
  const servers: Array<{ app: INestApplication; ds: DataSource; model: SlowModel; billed: AssistUsageInput[] }> = [];
  const users: BootstrappedUser[] = [];
  const secrets = new Map<string, string>();
  const vault = {
    writePolicy: () => Promise.resolve(),
    write: (path: string, value: string) => Promise.resolve(void secrets.set(path, value)),
    read: (path: string) => Promise.resolve(secrets.get(path)),
    kvCurrentVersion: () => Promise.resolve(1),
    kvDeleteMetadata: (path: string) => Promise.resolve(void secrets.delete(path)),
  };
  let proxy: http.Server;
  let next = 0;
  let orgId: string;
  let flowId: string;
  let token: string;

  beforeAll(async () => {
    for (let i = 0; i < 2; i++) {
      const billed: AssistUsageInput[] = [];
      const module = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(VaultClient)
        .useValue(vault)
        .overrideProvider(AssistUsageRecorder)
        .useValue({ recordAssistUsage: (input: AssistUsageInput) => Promise.resolve(void billed.push(input)) })
        .overrideProvider(AssistConfigService)
        .useValue({ resolveForOrg: jest.fn().mockResolvedValue({ status: 'OK', provider: 'ANTHROPIC', modelId: 'claude-opus-5-6', apiKey: 'sk-test', baseUrl: null, source: 'platform' }) })
        .compile();
      const app = module.createNestApplication();
      app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
      await app.listen(0, '127.0.0.1');
      const model = new SlowModel();
      module.get(AssistService).setProviderForTest(model);
      module.get(ComponentAssistService).setProviderForTest(model);
      servers.push({ app, ds: module.get(DataSource), model, billed });
    }
    // Sends every request to the other server than the one before, and passes a hang-up on, as a load balancer does.
    proxy = http.createServer((req, res) => {
      const { port } = (servers[next++ % 2].app.getHttpServer() as http.Server).address() as AddressInfo;
      const upstream = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: req.headers }, (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      });
      upstream.on('error', () => res.destroy());
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  }, 120_000);

  beforeEach(async () => {
    const { ds, app } = servers[0];
    const fixture = await seedOrgAndFlow(ds, { flowGraph: GRAPH });
    orgId = fixture.org.organizationId;
    flowId = fixture.flow.flowId;
    const { connectorId } = await ds.getRepository(Connector).findOneByOrFail({ vendor: 'generic_http' });
    await ds.getRepository(ConnectorInstance).insert({ connectorInstanceId: CONNECTION, organizationId: orgId, connectorId, name: 'example.com', authType: ConnectorAuthTypeENUM.NONE, metadata: {}, enabled: true });
    const user = await bootstrapTestUser(ds, orgId, app.get(JwtService), [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_PUBLISH, PermissionENUM.FLOW_EXECUTE], RoleENUM.ADMIN);
    users.push(user);
    token = user.accessToken;
    next = 0;
    for (const { model, billed } of servers) {
      model.calls = 0;
      model.stopped = 0;
      model.asked.length = 0;
      model.scripts.length = 0;
      model.reports = true;
      model.down = false;
      billed.length = 0;
    }
  });

  afterEach(async () => {
    const { ds } = servers[0];
    await ds.getRepository(AssistMessage).delete({ organizationId: orgId });
    await ds.getRepository(ConnectorInstanceUsage).delete({ organizationId: orgId });
    await ds.getRepository(ConnectorInstance).delete({ organizationId: orgId });
    await deleteSeededOrg(ds, orgId);
    await deleteBootstrappedUser(ds, users.pop()!);
  });

  afterAll(async () => {
    proxy.closeAllConnections();
    proxy.close();
    for (const { app } of servers) await app.close();
  });

  /** Opens a stream through the proxy. `leave` is what Stop and a closed tab do. */
  function open(path: string, body: object) {
    let text = '';
    let ended = false;
    const { port } = proxy.address() as AddressInfo;
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: `/organizations/${orgId}/${path}`, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, (res) => {
      res.on('data', (chunk: Buffer) => (text += chunk.toString()));
      res.on('end', () => (ended = true));
      res.on('error', () => undefined);
    });
    req.on('error', () => undefined);
    req.end(JSON.stringify(body));
    return { leave: () => req.destroy(), text: () => text, ended: () => ended };
  }

  const answers = () => servers[0].ds.getRepository(AssistMessage).find({ where: { organizationId: orgId, role: AssistMessageRoleENUM.ASSISTANT }, order: { createdAt: 'ASC' } });

  it.each([
    ['the panel of a flow', () => `flows/${flowId}/assist/messages`, { text: 'hello' }],
    ['the assistant of the organization', () => 'assist/messages', { text: 'hello' }],
  ])('%s: the model is stopped at once, on either server, and the turn is kept and what the vendor reported is billed', async (_name, path, body) => {
    for (const { model, billed } of servers) {
      const client = open(path(), body);
      await until('the first word', () => client.text().includes('Working'));
      client.leave();

      await until('the model is stopped', () => model.stopped === 1);
      await until('the turn is billed', () => billed.some((b) => b.eventName === 'assist_turn'));
      expect(model.calls).toBe(1);
      expect(billed.find((b) => b.eventName === 'assist_turn')?.usage).toMatchObject({ inputTokens: 100, outputTokens: 1 });
    }
    expect((await answers()).map((m) => m.blocks)).toEqual([[{ kind: 'text', text: 'Working' }], [{ kind: 'text', text: 'Working' }]]);
  });

  it.each([
    ['the panel of a flow', () => `flows/${flowId}/assist/messages`],
    ['the assistant of the organization', () => 'assist/messages'],
  ])('%s: when the model cannot be reached the answer ends with the error, not with done (svc-939-01)', async (_name, path) => {
    for (const { model } of servers) model.down = true;
    const client = open(path(), { text: 'hello' });
    await until('the answer ends', () => client.ended());
    const sent = [...client.text().matchAll(/^event: (.*)$/gm)].map(([, type]) => type).filter((type) => type !== 'conversation-meta');
    expect(sent).toEqual(['usage', 'error']);
    // The answer that failed is the one that is stored (svc-955-06).
    const error = JSON.parse(/^event: error\ndata: (.*)$/m.exec(client.text())![1]) as { messageId: string };
    expect(error.messageId).toBe((await answers())[0].id);
    expect((await answers()).map((m) => m.blocks)).toEqual([[expect.objectContaining({ kind: 'error', code: 'provider_stream_error' })]]);
  });

  it('the assistant of one step: the model is stopped at once, and what the vendor reported is billed', async () => {
    const [{ model, billed }] = servers;
    const client = open(`flows/${flowId}/component-assist/stream`, { vertexId: STEP, userPrompt: 'set the url' });
    await until('the model is asked', () => model.calls === 1);
    client.leave();

    await until('the model is stopped', () => model.stopped === 1);
    await until('the request is billed', () => billed.length === 1);
    expect(model.calls).toBe(1);
    expect(billed[0].usage).toMatchObject({ inputTokens: 100, outputTokens: 1 });
  });

  describe.each([
    ['the panel of a flow', () => `flows/${flowId}/assist/messages`, { text: 'hello' }],
    ['the assistant of the organization', () => 'assist/messages', { text: 'hello' }],
    ['the assistant of one step', () => `flows/${flowId}/component-assist/stream`, { vertexId: STEP, userPrompt: 'set the url' }],
  ])('%s', (_name, path, body) => {
    it('a stopped answer of which the vendor reports nothing charges nothing, and leaves a record with an estimate', async () => {
      const [{ model, billed }] = servers;
      model.reports = false;
      const client = open(path(), body);
      await until('the model is asked', () => model.calls === 1);
      client.leave();

      await until('the record', () => billed.some((b) => b.eventName !== 'assist_title'));
      const record = billed.find((b) => b.eventName !== 'assist_title')!;
      expect(record.usage).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 });
      const estimate = (record.metadata as { estimatedNotCharged: { inputTokens: number } }).estimatedNotCharged;
      expect(estimate.inputTokens).toBeGreaterThan(100);
    });

    it('a stopped answer counts for the limit of answers in a minute, over all servers', async () => {
      process.env.NODE_ENV = 'development'; // the limit is off in tests
      try {
        for (let i = 1; i <= 20; i++) {
          const client = open(path(), body);
          await until(`answer ${i} begins`, () => servers[0].model.calls + servers[1].model.calls === i);
          client.leave();
          await until(`answer ${i} stops`, () => servers[0].model.stopped + servers[1].model.stopped === i);
        }
        const refused = open(path(), body);
        await until('the refusal', refused.ended);
        expect(refused.text()).toContain('"statusCode":429');
        expect(servers[0].model.calls + servers[1].model.calls).toBe(20);
      } finally {
        process.env.NODE_ENV = 'test';
      }
    });
  });

  it('a confirmed action that is already running is finished and recorded, and no further round is paid for', async () => {
    const [first, second] = servers;
    first.model.scripts.push(publishCall);
    const question = open(`flows/${flowId}/assist/messages`, { text: 'publish it' });
    await until('the question', question.ended);
    expect(question.text()).toContain('confirmation-required');

    // The second server gets the answer. Its publish waits until the client has left.
    const flows = second.app.get(FlowService);
    const publish = flows.publish.bind(flows);
    let started = false;
    let goOn = (): void => undefined;
    const left = new Promise<void>((resolve) => (goOn = resolve));
    const spy = jest.spyOn(flows, 'publish').mockImplementation(async (...args) => {
      started = true;
      await left;
      return publish(...args);
    });
    const before = await second.ds.getRepository(Flow).findOneByOrFail({ flowId, organizationId: orgId });

    const answer = open(`flows/${flowId}/assist/messages`, { formSubmission: { callId: 'toolu_publish', values: { __confirmation: true, confirmed: true } } });
    await until('the publish starts', () => started);
    answer.leave();
    await new Promise((resolve) => setTimeout(resolve, 200));
    goOn();

    await until('the result is recorded', async () => (await answers()).some((m) => m.blocks.some((b) => b.kind === 'tool-result')));
    spy.mockRestore();
    const after = await second.ds.getRepository(Flow).findOneByOrFail({ flowId, organizationId: orgId });
    expect(after.publishedVersionId).not.toBe(before.publishedVersionId);
    expect(after.publishedVersionId).toBe(after.draftVersionId);
    const results = (await answers()).flatMap((m) => m.blocks).filter((b) => b.kind === 'tool-result');
    expect(results).toEqual([expect.objectContaining({ callId: 'toolu_publish', result: expect.objectContaining({ publishedVersionId: after.publishedVersionId }) as object })]);
    expect(second.model.calls).toBe(0);
  });

  describe('one turn at a time (svc-926-05)', () => {
    const leases = () => servers[0].ds.getRepository(AssistTurnLease);
    const panel = () => `flows/${flowId}/assist/messages`;
    const field = async (name: string): Promise<unknown> => {
      const flow = await servers[0].ds.getRepository(Flow).findOneOrFail({ where: { flowId, organizationId: orgId }, relations: { draftVersion: true } });
      return (flow.draftVersion!.data.nodes.find((n) => n.id === STEP)!.data as Record<string, unknown>)[name];
    };
    /** Holds back the next save of the first server until the returned function is called. */
    const holdSave = () => {
      const flows = servers[0].app.get(FlowService);
      const save = flows.updateData.bind(flows);
      const held = { reached: false, go: (): void => undefined };
      const wait = new Promise<void>((resolve) => (held.go = resolve));
      const spy = jest.spyOn(flows, 'updateData').mockImplementationOnce(async (...args) => {
        held.reached = true;
        await wait;
        return save(...args);
      });
      return Object.assign(held, { restore: () => spy.mockRestore() });
    };

    afterEach(() => leases().delete({ organizationId: orgId }));

    it('a message sent right after Stop starts from what the stopped turn saved, on another server', async () => {
      const [first, second] = servers;
      first.model.scripts.push(calls(set('url', 'https://one.example')));
      second.model.scripts.push(calls(set('method', 'POST')), says('done'));
      const save = holdSave();
      const a = open(panel(), { text: 'first' });
      await until('the first word', () => a.text().includes('Working'));
      a.leave();
      const b = open(panel(), { text: 'second' });
      await until('the stopped turn saves', () => save.reached);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(second.model.calls).toBe(0);
      save.go();

      await until('the second answer', b.ended);
      save.restore();
      expect([await field('url'), await field('method')]).toEqual(['https://one.example', 'POST']);
      expect(second.model.asked[0]).toContain('Working');
      expect(await leases().countBy({ organizationId: orgId })).toBe(0);
    });

    it('a message does not wait for the billing of the one before', async () => {
      const [first, second] = servers;
      first.model.scripts.push(says('one'));
      second.model.scripts.push(says('two'));
      let go = (): void => undefined;
      const spy = jest.spyOn(first.app.get(AssistUsageRecorder), 'recordAssistUsage').mockReturnValueOnce(new Promise((resolve) => (go = () => resolve('posted'))));
      const a = open(panel(), { text: 'first' });
      await until('the first answer', a.ended);
      const b = open(panel(), { text: 'second' });
      await until('the second answer', b.ended);
      expect(spy).toHaveBeenCalledTimes(1);
      go();
      spy.mockRestore();
      expect(b.text()).toContain('two');
      expect(second.model.asked[0]).toContain('one');
    });

    it('the same for the assistant of the organization: the next answer knows the one before', async () => {
      const [first, second] = servers;
      const a = open('assist/messages', { text: 'first' });
      await until('the first word', () => a.text().includes('Working'));
      const conversationId = /"conversationId":"([^"]+)"/.exec(a.text())![1];
      second.model.scripts.push(says('done'));
      const b = open('assist/messages', { text: 'second', conversationId });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(second.model.calls).toBe(0);
      a.leave();
      await until('the second answer', b.ended);
      expect(first.model.stopped).toBe(1);
      expect(second.model.asked[0]).toContain('Working');
    });

    it('a turn that another one took over saves nothing more, and says so', async () => {
      const [first] = servers;
      first.model.scripts.push(calls(set('url', 'https://old.example')));
      const a = open(panel(), { text: 'first' });
      await until('the first word', () => a.text().includes('Working'));
      // As when this server gave no sign of life for longer than the lease lasts.
      await leases().update({ organizationId: orgId, subjectId: flowId }, { holder: randomUUID() });
      a.leave();
      await until('the turn ends', async () => (await answers()).some((m) => m.blocks.some((b) => b.kind === 'error')));
      expect(await field('url')).toBe('https://example.com');
      expect((await answers())[0].blocks.at(-1)).toMatchObject({ kind: 'error', message: expect.stringContaining('a newer message took its place') as string });
      // The lease of the other one stays.
      expect(await leases().countBy({ organizationId: orgId })).toBe(1);
    });

    it('a confirmed publish of a turn that was taken over does not write the draft and does not publish', async () => {
      const [first, second] = servers;
      first.model.scripts.push(publishCall);
      const question = open(panel(), { text: 'publish it' });
      await until('the question', question.ended);
      const publish = jest.spyOn(second.app.get(FlowService), 'publish');
      const flows = second.app.get(FlowService);
      const save = flows.updateData.bind(flows);
      const spy = jest.spyOn(flows, 'updateData').mockImplementationOnce(async (...args) => {
        await leases().update({ organizationId: orgId, subjectId: flowId }, { holder: randomUUID() });
        return save(...args);
      });
      const answer = open(panel(), { formSubmission: { callId: 'toolu_publish', values: { __confirmation: true, confirmed: true } } });
      await until('the end', answer.ended);
      expect(publish).not.toHaveBeenCalled();
      expect(answer.text()).toContain('"code":"turn_taken_over"');
      expect(second.model.calls).toBe(0);
      publish.mockRestore();
      spy.mockRestore();
    });

    it('the lease of a server that died is taken over when it runs out', async () => {
      const [{ model }] = servers;
      model.scripts.push(says('done'));
      await leases().insert({ organizationId: orgId, subjectId: flowId, holder: randomUUID(), expiresAt: new Date(Date.now() + 1_500) });
      const a = open(panel(), { text: 'hello' });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(model.calls).toBe(0);
      await until('the answer', a.ended);
      expect(a.text()).toContain('done');
    });

    it('a turn renews its lease while it runs, and is told when another one has it', async () => {
      const ticks = jest.spyOn(globalThis, 'setInterval');
      const seen: number[] = [];
      const expiry = async () => (await leases().findOneByOrFail({ organizationId: orgId, subjectId: flowId })).expiresAt.getTime();
      let lost = 0;
      try {
        await servers[0].app.get(AssistTurnLock).run(
          orgId,
          flowId,
          new AbortController().signal,
          () => lost++,
          async (lease) => {
            const tick = ticks.mock.calls.find(([, ms]) => ms === TURN_LEASE_MS / 3)![0] as () => void;
            seen.push(await expiry());
            await new Promise((resolve) => setTimeout(resolve, 50));
            tick();
            await until('the renewal', async () => (await expiry()) > seen[0]);
            expect([lost, lease.isLost()]).toEqual([0, false]);
            await leases().update({ organizationId: orgId }, { holder: randomUUID() });
            tick();
            await until('the loss', () => lost === 1);
            expect(lease.isLost()).toBe(true);
          },
        );
      } finally {
        ticks.mockRestore();
      }
    });

    it('a server that froze inside a save holds no connection of the others: they see that it is busy (svc-933-02)', async () => {
      const frozen = servers[0].ds.createQueryRunner();
      await frozen.startTransaction();
      const waiting = async () => (await servers[0].ds.query<unknown[]>(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%assist_turn_leases%'`)).length;
      try {
        // Its lease has run out, and its transaction still has the lock that the fence took.
        await leases().insert({ organizationId: orgId, subjectId: flowId, holder: randomUUID(), expiresAt: new Date(Date.now() - 1_000) });
        await frozen.query('SELECT 1 FROM assist_turn_leases WHERE "organizationId" = $1 FOR SHARE', [orgId]);
        const left = new AbortController();
        let began = 0;
        const turns = servers.map(({ app }) =>
          app.get(AssistTurnLock).run(
            orgId,
            flowId,
            left.signal,
            () => undefined,
            () => Promise.resolve(void began++),
          ),
        );
        for (let i = 0; i < 20; i++) {
          expect(await waiting()).toBe(0);
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(began).toBe(0);
        await frozen.rollbackTransaction();
        await Promise.all(turns);
        expect(began).toBe(2);
      } finally {
        if (frozen.isTransactionActive) await frozen.rollbackTransaction();
        await frozen.release();
      }
    });

    it('a renewal does not wait for the own save, and the turn is not taken for lost (svc-933-02)', async () => {
      const ticks = jest.spyOn(globalThis, 'setInterval');
      try {
        await servers[0].app.get(AssistTurnLock).run(
          orgId,
          flowId,
          new AbortController().signal,
          () => undefined,
          async (lease) => {
            const tick = ticks.mock.calls.find(([, ms]) => ms === TURN_LEASE_MS / 3)![0] as () => void;
            await servers[0].ds.transaction(async (em) => {
              await lease.guard(em);
              tick();
              await new Promise((resolve) => setTimeout(resolve, 300));
              const blocked = await em.query<unknown[]>(`SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))`);
              expect(blocked).toEqual([]);
            });
            expect(lease.isLost()).toBe(false);
          },
        );
      } finally {
        ticks.mockRestore();
      }
    });

    describe('undo (svc-933-03)', () => {
      const undo = (i: number) => fetch(`${origin(i)}/organizations/${orgId}/flows/${flowId}/assist/undo`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
      const origin = (i: number) => `http://127.0.0.1:${((servers[i].app.getHttpServer() as http.Server).address() as AddressInfo).port}`;
      const turn = async (name: string, value: string) => {
        servers[next % 2].model.scripts.push(calls(set(name, value)), says('done'));
        const a = open(panel(), { text: name });
        await until('the answer', a.ended);
      };

      it('that arrives while the next turn saves does not take back the edit of that turn', async () => {
        await turn('url', 'https://one.example');
        next = 0;
        servers[0].model.scripts.push(calls(set('method', 'POST')), says('done'));
        const save = holdSave();
        const b = open(panel(), { text: 'second' });
        await until('the second turn saves', () => save.reached);
        const undone = undo(1);
        await new Promise((resolve) => setTimeout(resolve, 300));
        save.go();
        await until('the second answer', b.ended);
        const answer = await undone;
        save.restore();
        expect([answer.status, await answer.json()]).toEqual([409, expect.objectContaining({ code: 'undo_conflict' })]);
        expect([await field('url'), await field('method')]).toEqual(['https://one.example', 'POST']);
        // What the second turn did can still be undone.
        expect((await undo(1)).status).toBe(201);
        expect(await field('method')).toBeUndefined();
        expect(await field('url')).toBe('https://one.example');
      });

      it('during a turn is refused with a clear text, and the turn goes on', async () => {
        await turn('url', 'https://one.example');
        const b = open(panel(), { text: 'second' });
        await until('the first word', () => b.text().includes('Working'));
        const answer = await undo(0);
        expect([answer.status, await answer.json()]).toEqual([409, expect.objectContaining({ code: 'turn_in_progress', message: expect.stringContaining('still working') as string })]);
        b.leave();
        await until('the end', async () => (await leases().countBy({ organizationId: orgId })) === 0);
        expect((await undo(0)).status).toBe(201);
        expect(await field('url')).toBe('https://example.com');
      });

      it('compares the draft inside the save: an edit that a person saves at the same moment stays', async () => {
        await turn('url', 'https://one.example');
        const flows = servers[0].app.get(FlowService);
        const save = flows.updateData.bind(flows);
        const spy = jest.spyOn(flows, 'updateData').mockImplementationOnce(async (...args) => {
          const { data } = await flows.getById(orgId, flowId, { fromWriter: true });
          const mine = structuredClone(data) as FlowGraph;
          (mine.nodes.find((n) => n.id === STEP)!.data as Record<string, unknown>)['method'] = 'PUT';
          await save(orgId, flowId, mine, users.at(-1)!.user.userId);
          return save(...args);
        });
        const answer = await undo(0);
        spy.mockRestore();
        expect([answer.status, await answer.json()]).toEqual([409, expect.objectContaining({ code: 'undo_conflict' })]);
        expect([await field('url'), await field('method')]).toEqual(['https://one.example', 'PUT']);
      });
    });

    it('a message that waits can be stopped, and one that waits too long is refused with a clear text; neither is kept', async () => {
      await leases().insert({ organizationId: orgId, subjectId: flowId, holder: randomUUID(), expiresAt: new Date(Date.now() + 600_000) });
      const stopped = open(panel(), { text: 'stopped' });
      const refused = open(panel(), { text: 'refused' });
      await new Promise((resolve) => setTimeout(resolve, 500));
      stopped.leave();
      await until('the refusal', refused.ended, 25_000);
      expect(refused.text()).toContain('"code":"turn_in_progress"');
      expect(refused.text()).toContain('still finishing the previous message');
      await leases().delete({ organizationId: orgId });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(servers.map((s) => s.model.calls)).toEqual([0, 0]);
      expect(await servers[0].ds.getRepository(AssistMessage).countBy({ organizationId: orgId })).toBe(0);
    }, 40_000);

    it('requests that open a flow at the same moment share one conversation (svc-926-08)', async () => {
      const services = servers.map(({ app }) => app.get(AssistService));
      const opened = await Promise.all(Array.from({ length: 8 }, (_, i) => services[i % 2].loadConversation(orgId, flowId, users.at(-1)!.user.userId)));
      expect(new Set(opened.map((c) => c.id)).size).toBe(1);
    });
  });

  describe('a person saves while a turn runs (svc-947-01)', () => {
    const panel = () => `flows/${flowId}/assist/messages`;
    const draft = async () => {
      const flow = await servers[0].ds.getRepository(Flow).findOneOrFail({ where: { flowId, organizationId: orgId }, relations: { draftVersion: true } });
      return { version: flow.draftVersion!.versionNumber, graph: flow.draftVersion!.data, step: flow.draftVersion!.data.nodes.find((n) => n.id === STEP)!.data as Record<string, unknown> };
    };
    /** As the canvas does it: with the version that it shows. */
    const personSaves = async (change: Record<string, unknown> | FlowGraph) => {
      const { port } = (servers[1].app.getHttpServer() as http.Server).address() as AddressInfo;
      const url = `http://127.0.0.1:${port}/organizations/${orgId}/flows/${flowId}`;
      const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
      const { graph } = await draft();
      const flow = await servers[0].ds.getRepository(Flow).findOneByOrFail({ flowId, organizationId: orgId });
      const data = 'nodes' in change ? { ...change, viewport: graph.viewport } : { ...graph, nodes: graph.nodes.map((n) => (n.id === STEP ? { ...n, data: { ...n.data, ...change } } : n)) };
      const answer = await fetch(url, { method: 'PATCH', headers, body: JSON.stringify({ data, expectedVersionId: flow.draftVersionId }) });
      expect(answer.status).toBe(200);
    };
    /** The person is quicker than the next save of the turn on that server, by a moment. */
    const personSavesFirst = (server: number, change: Record<string, unknown> | ((ofTurn: FlowGraph) => FlowGraph[])) => {
      const flows = servers[server].app.get(FlowService);
      const save = flows.updateData.bind(flows);
      return jest.spyOn(flows, 'updateData').mockImplementationOnce(async (...args) => {
        for (const saved of typeof change === 'function' ? change(args[2]) : [change]) await personSaves(saved);
        return save(...args);
      });
    };
    const notSaved = (what: string) => expect.objectContaining({ kind: 'error', code: 'flow_changed_meanwhile', message: expect.stringContaining(what) as string }) as object;
    const runs = () => servers[0].ds.getRepository(FlowRun).countBy({ organizationId: orgId });

    it('after Stop: the version of the person stays, and the conversation says what was not saved, also to the model', async () => {
      const [first, second] = servers;
      first.model.scripts.push(calls(set('url', 'https://assistant.example'), set('timeout_ms', '5')));
      const a = open(panel(), { text: 'first' });
      await until('the first word', () => a.text().includes('Working'));
      await personSaves({ method: 'PUT' });
      a.leave();
      await until('the turn ends', async () => (await answers()).some((m) => m.blocks.some((b) => b.kind === 'error')));

      expect((await draft()).step).toEqual({ componentId: 'kineticflux.http_request', url: 'https://example.com', connectorInstanceId: CONNECTION, method: 'PUT' });
      expect((await answers())[0].blocks.at(-1)).toEqual(notSaved('url'));
      expect(JSON.stringify((await answers())[0].blocks.at(-1))).not.toContain('assistant.example');
      second.model.scripts.push(says('done'));
      const b = open(panel(), { text: 'second' });
      await until('the second answer', b.ended);
      expect(second.model.asked[0]).toContain('were not saved');
    });

    it('at the end of a turn: the stream says it too', async () => {
      servers[0].model.scripts.push(calls(set('url', 'https://assistant.example')), says('done'));
      const spy = personSavesFirst(0, { method: 'PUT' });
      const a = open(panel(), { text: 'first' });
      await until('the answer', a.ended);
      spy.mockRestore();
      expect((await draft()).step).toMatchObject({ url: 'https://example.com', method: 'PUT' });
      expect(a.text()).toContain('"code":"flow_changed_meanwhile"');
      expect((await answers())[0].blocks.filter((b) => b.kind === 'error')).toEqual([notSaved('url')]);
    });

    it('a fix that was approved is not written over it either, and the model is told', async () => {
      const [first, second] = servers;
      const fix = { rationale: 'the address is wrong', changes: [{ kind: 'set_field', vertexId: STEP, fieldName: 'url', value: 'https://assistant.example' }] };
      first.model.scripts.push(calls({ type: 'tool-call', id: 'toolu_fix', name: 'propose_flow_fix', input: fix }));
      const question = open(panel(), { text: 'fix it' });
      await until('the question', question.ended);
      second.model.scripts.push(says('done'));
      const spy = personSavesFirst(1, { method: 'PUT' });
      const answer = open(panel(), { formSubmission: { callId: 'toolu_fix', values: { __confirmation: true, confirmed: true } } });
      await until('the answer', answer.ended);
      spy.mockRestore();
      expect((await draft()).step).toMatchObject({ url: 'https://example.com', method: 'PUT' });
      expect(second.model.asked[0]).toContain('were not saved');
      expect((await answers()).flatMap((m) => m.blocks).filter((b) => b.kind === 'error')).toEqual([notSaved('url')]);
    });

    it('a test run and a publish do not start with a flow that the assistant has not seen', async () => {
      const [first, second] = servers;
      first.model.scripts.push(calls(set('url', 'https://assistant.example'), { type: 'tool-call', id: 'toolu_run', name: 'run_flow', input: { mode: 'test' } }), says('done'));
      let spy = personSavesFirst(0, { method: 'PUT' });
      const a = open(panel(), { text: 'try it' });
      await until('the answer', a.ended);
      spy.mockRestore();
      expect(await runs()).toBe(0);
      expect((await answers())[0].blocks).toContainEqual(expect.objectContaining({ kind: 'tool-result', callId: 'toolu_run', isError: true }));

      next = 0;
      first.model.scripts.push(publishCall);
      const question = open(panel(), { text: 'publish it' });
      await until('the question', question.ended);
      spy = personSavesFirst(1, { method: 'PATCH' });
      const publish = jest.spyOn(second.app.get(FlowService), 'publish');
      second.model.scripts.push(says('done'));
      const answer = open(panel(), { formSubmission: { callId: 'toolu_publish', values: { __confirmation: true, confirmed: true } } });
      await until('the end', answer.ended);
      expect(publish).not.toHaveBeenCalled();
      publish.mockRestore();
      spy.mockRestore();
      expect((await draft()).step.method).toBe('PATCH');
    });

    describe('a person saves what the assistant did, as the canvas shows it (svc-956-01)', () => {
      const HTTP = 'kineticflux.http_request';
      const add = { type: 'tool-call', id: 'toolu_add', name: 'add_node', input: { componentId: HTTP, position: { x: 300, y: 0 }, initialConfig: { url: 'https://new.example', method: 'GET' } } } as LlmStreamEvent;
      const added = (graph: FlowGraph) => graph.nodes.find((n) => n.data?.componentId === HTTP && n.id !== STEP);
      const withStep = (graph: FlowGraph, id: string, change: Record<string, unknown>): FlowGraph => ({ ...graph, nodes: graph.nodes.map((n) => (n.id === id ? { ...n, data: { ...n.data, ...change } } : n)) });
      const withoutAdded = (graph: FlowGraph): FlowGraph => ({ ...graph, nodes: graph.nodes.filter((n) => n.id !== added(graph)!.id) });
      const turn = async (saves: (ofTurn: FlowGraph) => FlowGraph[]) => {
        servers[0].model.scripts.push(calls(add, set('url', 'https://assistant.example')), says('done'));
        const spy = personSavesFirst(0, saves);
        const a = open(panel(), { text: 'first' });
        await until('the answer', a.ended);
        spy.mockRestore();
        const errors = (await answers())[0].blocks.filter((b) => b.kind === 'error' && b.code !== 'unwired_multi_node_flow');
        return { text: a.text(), errors, ...(await draft()) };
      };

      it('all of it: nothing is reported as lost, and nothing is saved again', async () => {
        const before = (await draft()).version;
        const { text, errors, version, graph, step } = await turn((g) => [g]);
        expect(errors).toEqual([]);
        expect(text).not.toContain('flow_changed_meanwhile');
        expect(version).toBe(before + 1);
        expect(step.url).toBe('https://assistant.example');
        expect(added(graph)?.data?.url).toBe('https://new.example');
        servers[1].model.scripts.push(says('done'));
        const b = open(panel(), { text: 'second' });
        await until('the second answer', b.ended);
        expect(servers[1].model.asked[0]).not.toContain('were not saved');
      });

      it('a part of it: only the rest is named', async () => {
        const { errors, graph, step } = await turn((g) => [withStep(g, STEP, { url: 'https://example.com' })]);
        expect(errors).toEqual([notSaved('(url)')]);
        expect(JSON.stringify(errors)).not.toContain('added');
        expect(step.url).toBe('https://example.com');
        expect(added(graph)).toBeDefined();
      });

      it('and changed the new step: it is theirs', async () => {
        const { errors, graph } = await turn((g) => [withStep(g, added(g)!.id, { url: 'https://person.example', method: 'PUT' })]);
        expect(errors).toEqual([]);
        expect(added(graph)?.data).toMatchObject({ url: 'https://person.example', method: 'PUT' });
      });

      it('and deleted the new step afterwards: it is theirs', async () => {
        const { errors, graph } = await turn((g) => [g, withoutAdded(g)]);
        expect(errors).toEqual([]);
        expect(added(graph)).toBeUndefined();
      });

      it('the turn goes on from what the person saved, and does not run what it has not seen', async () => {
        const run = (id: string) => ({ type: 'tool-call', id, name: 'run_flow', input: { mode: 'test' } }) as LlmStreamEvent;
        servers[0].model.scripts.push(calls(set('url', 'https://assistant.example'), run('toolu_1')), calls(run('toolu_2'), set('method', 'POST')), says('done'));
        const spy = personSavesFirst(0, (g) => [withStep(g, STEP, { timeoutSeconds: 9 })]);
        const a = open(panel(), { text: 'try it' });
        await until('the answer', a.ended);
        spy.mockRestore();
        const { blocks } = (await answers())[0];
        expect(blocks).toContainEqual(expect.objectContaining({ kind: 'tool-result', callId: 'toolu_1', isError: true }));
        expect(blocks).not.toContainEqual(expect.objectContaining({ kind: 'tool-result', callId: 'toolu_2', isError: true }));
        expect(await runs()).toBe(1);
        expect(blocks.filter((b) => b.kind === 'error' && b.code === 'flow_changed_meanwhile')).toEqual([]);
        expect((await draft()).step).toMatchObject({ url: 'https://assistant.example', timeoutSeconds: 9, method: 'POST' });
        // An undo would take back what the person did as well.
        expect((await servers[0].app.get(AssistUndoService).getAvailability(orgId, flowId)).available).toBe(false);
      });
    });

    describe('what is started is what the assistant saved or saw (svc-955-04, svc-955-06)', () => {
      const run = (id: string) => ({ type: 'tool-call', id, name: 'run_flow', input: { mode: 'test' } }) as LlmStreamEvent;
      const yes = (callId: string) => ({ formSubmission: { callId, values: { __confirmation: true, confirmed: true } } });
      const published = async () => (await servers[0].ds.getRepository(Flow).findOneByOrFail({ flowId, organizationId: orgId })).publishedVersionId;
      const resultOf = async (callId: string) => (await answers()).flatMap((m) => m.blocks).find((b) => b.kind === 'tool-result' && b.callId === callId);
      const refused = (callId: string) => expect.objectContaining({ kind: 'tool-result', callId, isError: true, result: { error: { code: 'tool_error', message: expect.stringMatching(/changed the flow|flow was changed/) as string } } }) as object;
      const ask = async (path = panel(), call = publishCall) => {
        servers[0].model.scripts.push(call);
        const question = open(path, { text: 'publish it' });
        await until('the question', question.ended);
        expect(question.text()).toContain('confirmation-required');
        return question.text();
      };
      const answer = async (body: object, path = panel()) => {
        servers[1].model.scripts.push(says('done'));
        const a = open(path, body);
        await until('the answer', a.ended);
      };
      /** The change of a person comes between the save of the assistant and the start. */
      const personSavesBeforePublish = () => {
        const flows = servers[1].app.get(FlowService);
        const publish = flows.publish.bind(flows);
        return jest.spyOn(flows, 'publish').mockImplementationOnce(async (...args) => {
          await personSaves({ method: 'PUT' });
          return publish(...args);
        });
      };

      it('a save right before the publish does not go live', async () => {
        const before = await published();
        await ask();
        const spy = personSavesBeforePublish();
        await answer(yes('toolu_publish'));
        spy.mockRestore();
        expect(await resultOf('toolu_publish')).toEqual(refused('toolu_publish'));
        expect(await published()).toBe(before);
        expect((await draft()).step.method).toBe('PUT');
      });

      it.each([
        ['during the turn', false],
        ['right before the run', true],
      ])('a turn that changed nothing does not test what a person saved %s, until it has seen it', async (_when, late) => {
        servers[0].model.scripts.push(calls(run('toolu_1')), calls(run('toolu_2')), says('done'));
        const runner = servers[0].app.get(RunsEnqueueService);
        const enqueue = runner.enqueue.bind(runner);
        const spy = jest.spyOn(runner, 'enqueue').mockImplementationOnce(async (input) => {
          if (late) await personSaves({ method: 'HEAD' });
          return enqueue(input);
        });
        const { model } = servers[0];
        const think = model.streamTurn.bind(model);
        const slow = jest.spyOn(model, 'streamTurn').mockImplementationOnce(async function* (req, signal) {
          if (!late) await personSaves({ method: 'HEAD' });
          yield* think(req, signal);
        });
        const a = open(panel(), { text: 'try it' });
        await until('the answer', a.ended);
        spy.mockRestore();
        slow.mockRestore();
        expect(await resultOf('toolu_1')).toEqual(refused('toolu_1'));
        expect(await resultOf('toolu_2')).not.toMatchObject({ isError: true });
        const started = await servers[0].ds.getRepository(FlowRun).findBy({ organizationId: orgId });
        const flow = await servers[0].ds.getRepository(Flow).findOneByOrFail({ flowId, organizationId: orgId });
        expect(started.map((r) => r.flowVersionId)).toEqual([flow.draftVersionId]);
      });

      it('a yes is not for a flow that was changed after the question; asked again, it is published', async () => {
        const before = await published();
        await ask();
        await personSaves({ method: 'PUT' });
        await answer(yes('toolu_publish'));
        expect(await resultOf('toolu_publish')).toEqual(refused('toolu_publish'));
        expect(servers[1].model.asked.at(-1)).toContain('flow was changed');
        expect(await published()).toBe(before);

        const again = [{ ...publishCall[0], id: 'toolu_again' }, ...publishCall.slice(1)] as LlmStreamEvent[];
        next = 0;
        await ask(panel(), again);
        await answer(yes('toolu_again'));
        expect(await resultOf('toolu_again')).not.toMatchObject({ isError: true });
        expect(await published()).not.toBe(before);
      });

      it('a step that was only moved after the question changes nothing of the yes', async () => {
        const before = await published();
        await ask();
        const { graph } = await draft();
        await personSaves({ ...graph, nodes: graph.nodes.map((n) => ({ ...n, position: { x: n.position.x + 50, y: 7 } })) });
        await answer(yes('toolu_publish'));
        expect(await resultOf('toolu_publish')).not.toMatchObject({ isError: true });
        expect(await published()).not.toBe(before);
        expect((await draft()).graph.nodes.every((n) => n.position.y === 7)).toBe(true);
      });

      it('what the assistant itself had changed before the question is what the yes is for', async () => {
        await ask(panel(), calls(set('method', 'POST'), publishCall[0]));
        await answer(yes('toolu_publish'));
        expect(await resultOf('toolu_publish')).not.toMatchObject({ isError: true });
        expect((await draft()).step.method).toBe('POST');
      });

      it('a change that the assistant had not seen when it asked is not in the yes', async () => {
        const before = await published();
        const spy = personSavesFirst(0, (g) => [{ ...g, nodes: g.nodes.map((n) => (n.id === STEP ? { ...n, data: { ...n.data, timeoutSeconds: 9 } } : n)) }]);
        await ask(panel(), calls(set('method', 'POST'), publishCall[0]));
        spy.mockRestore();
        await answer(yes('toolu_publish'));
        expect(await resultOf('toolu_publish')).toEqual(refused('toolu_publish'));
        expect(await published()).toBe(before);
      });

      it.each([
        ['after the question', false],
        ['right before the publish', true],
      ])('the assistant of the organization: a flow that was changed %s is not published', async (_when, late) => {
        await personSaves({ method: 'POST' });
        const before = await published();
        const byId = calls({ type: 'tool-call', id: 'toolu_by_id', name: 'publish_flow_by_id', input: { flowId } });
        const conversationId = /"conversationId":"([^"]+)"/.exec(await ask('assist/messages', byId))![1];
        if (!late) await personSaves({ method: 'PUT' });
        const spy = late ? personSavesBeforePublish() : undefined;
        await answer({ ...yes('toolu_by_id'), conversationId }, 'assist/messages');
        spy?.mockRestore();
        expect(await resultOf('toolu_by_id')).toEqual(refused('toolu_by_id'));
        expect(await published()).toBe(before);
      });
    });

    describe('a person only moves a step, in a tab that does not show the change of the assistant (svc-968-05)', () => {
      const moved = async (y: number): Promise<FlowGraph> => {
        const { graph } = await draft();
        return { ...graph, nodes: graph.nodes.map((n) => (n.id === STEP ? { ...n, position: { x: 7, y } } : n)) };
      };
      const run = { type: 'tool-call', id: 'toolu_run', name: 'run_flow', input: { mode: 'test' } } as LlmStreamEvent;

      it('both are saved, and the step stays where it was put', async () => {
        servers[0].model.scripts.push(calls(set('url', 'https://assistant.example'), run), calls(set('method', 'POST')), says('done'));
        const spy = personSavesFirst(0, { ...(await moved(9)) });
        const a = open(panel(), { text: 'try it' });
        await until('the answer', a.ended);
        spy.mockRestore();
        expect((await answers())[0].blocks.filter((b) => b.kind === 'error')).toEqual([]);
        expect(await runs()).toBe(1);
        const { graph, step } = await draft();
        expect(step).toMatchObject({ url: 'https://assistant.example', method: 'POST' });
        expect(graph.nodes.map((n) => n.position)).toEqual([GRAPH.nodes[0].position, { x: 7, y: 9 }]);
      });

      it('an undo of the change leaves the step there', async () => {
        servers[0].model.scripts.push(calls(set('url', 'https://assistant.example')), says('done'));
        const spy = personSavesFirst(0, { ...(await moved(9)) });
        const a = open(panel(), { text: 'try it' });
        await until('the answer', a.ended);
        spy.mockRestore();
        const undo = servers[0].app.get(AssistUndoService);
        const { revertedGraph } = await undo.undoLastChange(orgId, flowId, users.at(-1)!.user.userId);
        const step = revertedGraph.nodes.find((n) => n.id === STEP)!;
        expect(step).toMatchObject({ position: { x: 7, y: 9 }, data: { url: 'https://example.com' } });
      });
    });

    describe('a yes to a production run is for the version that was live when it was asked (svc-968-04)', () => {
      const flows = () => servers[0].app.get(FlowService);
      const goLive = async (change: Record<string, unknown> | FlowGraph) => {
        await personSaves(change);
        await flows().publish(orgId, flowId, users.at(-1)!.user.userId);
      };
      const versionsRun = async () => (await servers[0].ds.getRepository(FlowRun).findBy({ organizationId: orgId })).filter((r) => r.flowRunId !== earlier).map((r) => r.flowVersionId);
      let earlier: string | undefined;
      afterEach(() => (earlier = undefined));
      /** A run of the live version that has ended. */
      const earlierRun = async (versionMode?: string) => {
        const run = await servers[0].app.get(RunsEnqueueService).enqueue({ organizationId: orgId, flowId, actorUserId: users.at(-1)!.user.userId, triggeredBy: RunTriggerENUM.MANUAL_UI, inputs: {} });
        await servers[0].ds.getRepository(FlowRun).update({ flowRunId: run.flowRunId }, { status: RunStatusENUM.SUCCEEDED });
        earlier = run.flowRunId;
        return { flowRunId: earlier, versionMode };
      };
      const live = async () => (await servers[0].ds.getRepository(Flow).findOneByOrFail({ flowId, organizationId: orgId })).publishedVersionId;
      const resultOf = async (callId: string) => (await answers()).flatMap((m) => m.blocks).find((b) => b.kind === 'tool-result' && b.callId === callId);

      describe.each([
        ['the panel of a flow', () => panel(), 'run_flow', () => ({ mode: 'prod' })],
        ['the assistant of the organization', () => 'assist/messages', 'run_flow_by_id', () => ({ mode: 'prod', flowId })],
        ['a re-run in the panel (svc-016-06)', () => panel(), 'rerun_run', () => earlierRun()],
        ['a re-run in the assistant of the organization (svc-016-06)', () => 'assist/messages', 'rerun_run', () => earlierRun('CURRENT')],
      ])('%s', (_surface, path, name, input) => {
        const askAndSayYes = async (meanwhile: () => Promise<void>, late?: () => Promise<void>) => {
          await goLive({ method: 'POST' });
          servers[0].model.scripts.push(calls({ type: 'tool-call', id: 'toolu_prod', name, input: await input() }));
          const question = open(path(), { text: 'run it' });
          await until('the question', question.ended);
          expect(question.text()).toContain('confirmation-required');
          const conversationId = /"conversationId":"([^"]+)"/.exec(question.text())?.[1];
          await meanwhile();
          const runner = servers[1].app.get(RunsEnqueueService);
          const enqueue = runner.enqueue.bind(runner);
          const spy = jest.spyOn(runner, 'enqueue').mockImplementationOnce(async (run) => {
            await late?.();
            return enqueue(run);
          });
          servers[1].model.scripts.push(says('done'));
          const answer = open(path(), { ...(conversationId && { conversationId }), formSubmission: { callId: 'toolu_prod', values: { __confirmation: true, confirmed: true } } });
          await until('the answer', answer.ended);
          spy.mockRestore();
        };
        const refused = () => expect.objectContaining({ isError: true, result: { error: { code: 'tool_error', message: expect.stringMatching(/version.*published after you asked.*not run/) as string } } }) as object;

        it('it runs', async () => {
          await askAndSayYes(() => Promise.resolve());
          expect(await versionsRun()).toEqual([await live()]);
        });

        it('not one that was published after the question', async () => {
          await askAndSayYes(() => goLive({ method: 'PUT' }));
          expect(await resultOf('toolu_prod')).toEqual(refused());
          expect(await versionsRun()).toEqual([]);
          expect(servers[1].model.asked.at(-1)).toContain('published after you asked');
        });

        it('nor one that is published right before the run', async () => {
          await askAndSayYes(
            () => Promise.resolve(),
            () => goLive({ method: 'PUT' }),
          );
          expect(await resultOf('toolu_prod')).toEqual(refused());
          expect(await versionsRun()).toEqual([]);
        });

        it('a draft that was saved, or a version in which a step was only moved, changes nothing', async () => {
          await askAndSayYes(async () => {
            const { graph } = await draft();
            await goLive({ ...graph, nodes: graph.nodes.map((n) => ({ ...n, position: { x: 1, y: 1 } })) });
            await personSaves({ method: 'PUT' });
          });
          expect(await versionsRun()).toEqual([await live()]);
        });
      });
    });

    describe('a test run of a draft with a step that changes something waits for a yes to that draft (svc-016-05)', () => {
      const resultOf = async (callId: string) => (await answers()).flatMap((m) => m.blocks).find((b) => b.kind === 'tool-result' && b.callId === callId);
      const testRun = (name: string) => ({ type: 'tool-call', id: 'toolu_test', name, input: { mode: 'test', ...(name === 'run_flow_by_id' && { flowId }) } }) as LlmStreamEvent;

      describe.each([
        ['the panel of a flow', () => panel(), 'run_flow'],
        ['the assistant of the organization', () => 'assist/messages', 'run_flow_by_id'],
      ])('%s', (_surface, path, name) => {
        const ask = async () => {
          servers[0].model.scripts.push(calls(testRun(name)));
          const question = open(path(), { text: 'try it' });
          await until('the question', question.ended);
          expect(question.text()).toContain('confirmation-required');
          expect(await runs()).toBe(0);
          return { text: question.text(), conversationId: /"conversationId":"([^"]+)"/.exec(question.text())?.[1] };
        };
        const answer = async (conversationId: string | undefined, confirmed = true) => {
          servers[1].model.scripts.push(says('done'));
          const a = open(path(), { ...(conversationId && { conversationId }), formSubmission: { callId: 'toolu_test', values: { __confirmation: true, confirmed } } });
          await until('the answer', a.ended);
        };
        const refused = () => expect.objectContaining({ isError: true, result: { error: { code: 'tool_error', message: expect.stringMatching(/changed after you asked.*Nothing was run/) as string } } }) as object;

        it('the card names the step, and after the yes it runs once', async () => {
          await personSaves({ method: 'POST' });
          const { text, conversationId } = await ask();
          expect(text).toMatch(/something: ..HTTP Request/i);
          await answer(conversationId);
          expect(await resultOf('toolu_test')).not.toMatchObject({ isError: true });
          const started = await servers[0].ds.getRepository(FlowRun).findBy({ organizationId: orgId });
          const flow = await servers[0].ds.getRepository(Flow).findOneByOrFail({ flowId, organizationId: orgId });
          expect(started.map((r) => r.flowVersionId)).toEqual([flow.draftVersionId]);
        });

        it('a draft that was changed after the question does not run', async () => {
          await personSaves({ method: 'POST' });
          const { conversationId } = await ask();
          await personSaves({ url: 'https://person.example' });
          await answer(conversationId);
          expect(await resultOf('toolu_test')).toEqual(refused());
          expect(await runs()).toBe(0);
        });

        it.each<[string, (c: ConnectorInstance) => Promise<unknown>, boolean]>([
          ['has another target', (c) => servers[0].app.get(ConnectorInstanceService).update(orgId, c.connectorInstanceId, { credsJson: { baseUrl: 'https://two.invalid', accessToken: 'second-token-000000000' } }, users.at(-1)!.user.userId), true],
          ['has another value of its secret', (c) => servers[0].app.get(SecretRefService).setValue(orgId, c.secretRefId!, 'third-token-0000000000', { userId: users.at(-1)!.user.userId, may: () => true }), true],
          ['got a renewed token', (c) => servers[0].app.get(SecretRefService).update(orgId, c.secretRefId!, { value: 'renewed-token-0000000000' }, 'system-oauth-refresh'), false],
        ])('a connection that %s after the question', async (_name, change, isRefused) => {
          const { ds, app } = servers[0];
          const { connectorId } = await ds.getRepository(Connector).findOneByOrFail({ vendor: 'gitlab' });
          const instance = await app.get(ConnectorInstanceService).create(orgId, { connectorId, name: `lab ${randomUUID()}`, credsJson: { baseUrl: 'https://one.invalid', accessToken: 'first-token-0000000000' } } as never, users.at(-1)!.user.userId);
          await personSaves({ method: 'POST', connectorInstanceId: instance.connectorInstanceId });
          const { text, conversationId } = await ask();
          expect(text).toContain('with the connection');
          await change(instance);
          await answer(conversationId);
          if (isRefused) expect(await resultOf('toolu_test')).toMatchObject({ isError: true, result: { error: { message: expect.stringMatching(/connection of the flow was changed after you asked.*Nothing was run/) as string } } });
          else expect(await resultOf('toolu_test')).not.toMatchObject({ isError: true });
          expect(await runs()).toBe(isRefused ? 0 : 1);
        });

        it('nor one that was changed while the card was made', async () => {
          await personSaves({ method: 'POST' });
          const instances = servers[0].app.get(ConnectorInstanceService);
          const list = instances.listForOrg.bind(instances);
          const spy = jest.spyOn(instances, 'listForOrg').mockImplementationOnce(async (...args) => {
            await personSaves({ url: 'https://person.example' });
            return list(...args);
          });
          const { conversationId } = await ask();
          spy.mockRestore();
          await answer(conversationId);
          expect(await resultOf('toolu_test')).toEqual(refused());
          expect(await runs()).toBe(0);
        });

        it('a no counts, also when the draft only reads by then', async () => {
          await personSaves({ method: 'POST' });
          const { conversationId } = await ask();
          await personSaves({ method: 'GET' });
          await answer(conversationId, false);
          expect(await resultOf('toolu_test')).toMatchObject({ result: { declined: true } });
          expect(await runs()).toBe(0);
        });

        it('a flow that only reads runs without a question', async () => {
          servers[0].model.scripts.push(calls(testRun(name)), says('done'));
          const a = open(path(), { text: 'try it' });
          await until('the answer', a.ended);
          expect(a.text()).not.toContain('confirmation-required');
          expect(await runs()).toBe(1);
        });
      });

      it('what the assistant changed in the same turn is in the question and in the run', async () => {
        servers[0].model.scripts.push(calls(set('method', 'DELETE'), testRun('run_flow')));
        const question = open(panel(), { text: 'delete it' });
        await until('the question', question.ended);
        expect(question.text()).toContain('confirmation-required');
        servers[1].model.scripts.push(says('done'));
        const a = open(panel(), { formSubmission: { callId: 'toolu_test', values: { __confirmation: true, confirmed: true } } });
        await until('the answer', a.ended);
        expect(await resultOf('toolu_test')).not.toMatchObject({ isError: true });
        expect(await runs()).toBe(1);
      });

      it('a run over the limit is refused without a question', async () => {
        const assist = servers[0].app.get<{ loadAutonomyOverrides: () => Promise<object> }>(AssistService);
        const cap = jest.spyOn(assist, 'loadAutonomyOverrides').mockResolvedValue({ maxSelfDrivenRuns: 1 });
        servers[0].model.scripts.push(calls({ type: 'tool-call', id: 'toolu_first', name: 'run_flow', input: { mode: 'test' } }), calls(set('method', 'POST'), testRun('run_flow')), says('done'));
        const a = open(panel(), { text: 'try it' });
        await until('the answer', a.ended);
        cap.mockRestore();
        expect(a.text()).not.toContain('confirmation-required');
        expect(await resultOf('toolu_test')).toMatchObject({ isError: true, result: { error: { code: 'autonomy_cap_reached' } } });
      });
    });

    it('a turn that saves twice is no conflict with itself, nor is a person who saved the flow as it was', async () => {
      servers[0].model.scripts.push(calls(set('url', 'https://one.example'), { type: 'tool-call', id: 'toolu_run', name: 'run_flow', input: { mode: 'test' } }), calls(set('method', 'POST')), says('done'));
      const spy = personSavesFirst(0, {});
      const a = open(panel(), { text: 'try it' });
      await until('the answer', a.ended);
      spy.mockRestore();
      expect(await runs()).toBe(1);
      expect((await draft()).step).toMatchObject({ url: 'https://one.example', method: 'POST' });
      expect((await answers())[0].blocks.filter((b) => b.kind === 'error')).toEqual([]);
    });

    it('a turn that changed nothing and asks something writes nothing', async () => {
      const form = { title: 'Which one?', fields: [{ name: 'which', kind: 'text', label: 'Which one?', required: true }] };
      servers[0].model.scripts.push(calls({ type: 'tool-call', id: 'toolu_ask', name: 'request_user_input', input: form }));
      const before = (await draft()).version;
      const a = open(panel(), { text: 'help' });
      await until('the question', a.ended);
      expect(a.text()).toContain('form-prompt');
      expect((await draft()).version).toBe(before);
      expect((await answers())[0].blocks.filter((b) => b.kind === 'error')).toEqual([]);
    });
  });

  it('a test run saved the draft and the last save of the turn fails: what was saved can be undone (svc-926-04)', async () => {
    const [{ app, model }] = servers;
    const flows = app.get(FlowService);
    const save = flows.updateData.bind(flows);
    let saves = 0;
    const spy = jest.spyOn(flows, 'updateData').mockImplementation((...args) => (++saves === 1 ? save(...args) : Promise.reject(new Error('the database is away'))));
    model.scripts.push(calls(set('url', 'https://one.example'), { type: 'tool-call', id: 'toolu_run', name: 'run_flow', input: { mode: 'test' } }), calls(set('url', 'https://two.example')), says('done'));
    const a = open(`flows/${flowId}/assist/messages`, { text: 'try it' });
    await until('the answer', a.ended);
    expect(saves).toBe(2);
    spy.mockRestore();
    const undo = app.get(AssistUndoService);
    const urlOf = (graph: unknown) => ((graph as FlowGraph).nodes.find((n) => n.id === STEP)!.data as Record<string, unknown>).url;
    const offered = await undo.getAvailability(orgId, flowId);
    expect(offered.available).toBe(true);
    expect(urlOf((await undo.undoLastChange(orgId, flowId, users.at(-1)!.user.userId)).revertedGraph)).toBe('https://example.com');
  });
});
