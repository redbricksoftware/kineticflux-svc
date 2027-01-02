/**
 * A live view of a run must end when the run ends, also when no worker finished it.
 * With a real Redis, the real event emitter and the service that serves the view.
 *
 * Needs Docker. Run via `npm run test:int`.
 */
import { EventEmitter } from 'node:events';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import type { Response } from 'express';
import { Redis } from 'ioredis';
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import type { FlowRun } from '@kineticflux/shared-dto';
import type { Repository } from 'typeorm';
import type { SseSlotAccountingService } from '../shared/sse/sseSlotAccounting.service.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { workerSentRunFinished } from '../runs/runTerminalEvent.js';
import { RunFinishedEventController } from './eventControllers/runFinished.eventController.js';
import { RunEventsService } from './services/runEvents.service.js';
import { RunEventsTailService } from './services/runEventsTail.service.js';
import { PUBLISH_REDIS_CLIENT } from './services/streamToPubSubBridge.service.js';

let container: StartedTestContainer;
let app: TestingModule;
let publisher: Redis;
let reader: Redis;
/** Blocks, so it needs a connection of its own. */
let follower: Redis;

beforeAll(async () => {
  container = await new GenericContainer('redis:7').withExposedPorts(6379).withStartupTimeout(60_000).start();
  const url = `redis://${container.getHost()}:${container.getMappedPort(6379)}`;
  publisher = new Redis(url);
  reader = new Redis(url);
  follower = new Redis(url);
  app = await Test.createTestingModule({
    imports: [EventEmitterModule.forRoot()],
    providers: [KFEventEmitterV2, RunFinishedEventController, { provide: PUBLISH_REDIS_CLIENT, useValue: publisher }],
  }).compile();
  await app.init();
}, 180_000);

afterAll(async () => {
  await app?.close();
  publisher?.disconnect();
  reader?.disconnect();
  follower?.disconnect();
  await container?.stop();
}, 60_000);

/** Opens a live view; resolves with what it received once svc has ended it. */
function openView(flowRunId: string): { ended: Promise<string>; close: () => void } {
  let body = '';
  const res = Object.assign(new EventEmitter(), {
    writableEnded: false,
    destroyed: false,
    setHeader: () => undefined,
    flushHeaders: () => undefined,
    write: (chunk: string) => {
      body += chunk;
      return true;
    },
    end() {
      this.writableEnded = true;
    },
  });
  const slots = { admit: () => Promise.resolve({ admitted: true, count: 1 }), touch: () => Promise.resolve(), release: () => Promise.resolve() } as unknown as SseSlotAccountingService;
  const view = new RunEventsService({} as Repository<FlowRun>, reader, slots, new RunEventsTailService(follower)).pipeStream('org-1', flowRunId, '0-0', res as unknown as Response, 'user-1');
  return { ended: view.then(() => body), close: () => res.emit('close') };
}

it.each<[string, 'run.failed' | 'run.cancelled' | 'run.completed' | 'run.timed_out', { errorType?: string | null }, string]>([
  ['its worker was lost', 'run.failed', { errorType: 'worker_lost' }, 'FAILED'],
  ['its job was lost', 'run.failed', { errorType: 'enqueue_lost' }, 'FAILED'],
  ['it was cancelled while it waited', 'run.cancelled', { errorType: null }, 'CANCELLED'],
  ['an on-prem agent finished it', 'run.completed', {}, 'SUCCEEDED'],
  ['an on-prem agent ran out of time', 'run.timed_out', {}, 'TIMED_OUT'],
])(
  'the live view of a run ends when %s',
  async (_name, event, payload, status) => {
    const flowRunId = `run-${event}`;
    const { ended } = openView(flowRunId);
    await app.get(KFEventEmitterV2).sendMessage(event, { flowRunId, organizationId: 'org-1', flowId: 'flow-1', ...payload, ...(event === 'run.failed' && workerSentRunFinished(payload.errorType) ? { runFinishedSent: true } : {}) });
    const body = await ended;
    expect(body).toContain('event: run-finished');
    expect(body).toContain(`"status":"${status}"`);
  },
  20_000,
);

it('sends nothing when the worker has sent run-finished itself', async () => {
  const before = await publisher.xlen('kf:run-events');
  await app.get(KFEventEmitterV2).sendMessage('run.failed', { flowRunId: 'run-w', organizationId: 'org-1', flowId: 'flow-1', runFinishedSent: workerSentRunFinished('EngineError') });
  await new Promise((r) => setTimeout(r, 200));
  expect(await publisher.xlen('kf:run-events')).toBe(before);
});
