import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { AssistMessageRoleENUM, Flow, type FlowGraph, PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { AssistConfigService } from '../src/assist-config/services/assist-config.service.js';
import { AssistMessage } from '../src/assist/entities/assist-message.entity.js';
import type { LlmProvider, LlmStreamEvent } from '../src/assist/llm/types.js';
import { AssistService } from '../src/assist/services/assist.service.js';
import type { AssistUsageInput } from '../src/assist/usage/assistUsageRecorder.service.js';
import { AssistUsageRecorder } from '../src/assist/usage/assistUsageRecorder.service.js';
import { ComponentAssistService } from '../src/component-assist/services/component-assist.service.js';
import { FlowService } from '../src/flows/services/flow.service.js';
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
const publishCall = [{ type: 'tool-call', id: 'toolu_publish', name: 'publish_flow', input: {} }, usage(100, 5), { type: 'stop', reason: 'complete' }] as LlmStreamEvent[];

/** A model that says one word and then thinks until it is told to stop. */
class SlowModel implements LlmProvider {
  calls = 0;
  stopped = 0;
  /** Whether the vendor says what a stopped answer used. Anthropic does so for the input, OpenAI not at all. */
  reports = true;
  /** What the next requests answer at once. */
  readonly scripts: LlmStreamEvent[][] = [];

  async *streamTurn(_req: unknown, signal: AbortSignal): AsyncIterable<LlmStreamEvent> {
    this.calls++;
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
const GRAPH: FlowGraph = {
  nodes: [
    { id: 'start', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'generic.manual_trigger' } },
    { id: STEP, type: 'component', position: { x: 200, y: 0 }, data: { componentId: 'kineticflux.http_request', url: 'https://example.com' } },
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
        .useValue({ writePolicy: jest.fn().mockResolvedValue(undefined) })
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
    const user = await bootstrapTestUser(ds, orgId, app.get(JwtService), [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_PUBLISH], RoleENUM.ADMIN);
    users.push(user);
    token = user.accessToken;
    next = 0;
    for (const { model, billed } of servers) {
      model.calls = 0;
      model.stopped = 0;
      model.scripts.length = 0;
      model.reports = true;
      billed.length = 0;
    }
  });

  afterEach(async () => {
    const { ds } = servers[0];
    await ds.getRepository(AssistMessage).delete({ organizationId: orgId });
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
});
