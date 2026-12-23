/**
 * Integration tests for the ADR-B2 self-healing SSE surfaces against a REAL
 * Redis (testcontainer): platform health (P2), queue health (P3, including its
 * snapshot cache) and org-vault operations (P4).
 *
 * `redisFanoutBus.int-spec.ts` proves the BUS crosses pods. These specs prove
 * each converted SURFACE does — producer service on one pod, consumer service on
 * another, over separate connections to one Redis, which is the deployed shape.
 * The unit specs use `FakeFanoutHub`, whose delivery is synchronous and
 * in-process; they pin that the call sites are wired to the bus, but they cannot
 * catch a publisher and subscriber landing on different instances, a
 * subscribe-mode command restriction, or a payload that does not survive the
 * JSON wire (a `Date` on the health transition, say).
 *
 * HOW TO RUN (needs Docker; self-contained otherwise — no DB, no Vault):
 *   cd svc && KF_E2E_VAULT=skip NODE_OPTIONS=--experimental-vm-modules NODE_ENV=test \
 *     npx jest --config ./jest-integration.cjs --runTestsByPath src/shared/eventing/sseSurfaces.int-spec.ts
 */
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import { Redis } from 'ioredis';
import type { Response } from 'express';
import type { HealthTransitionDTO } from '@kineticflux/shared-dto/platform/healthTransition.dto';
import type { QueueHealthEventDTO, QueueHealthSnapshotDTO } from '@kineticflux/shared-dto/health/queueHealth.dto';
import { RedisFanoutBus } from './redisFanoutBus.service.js';
import { HEALTH_TRANSITIONS_FANOUT_CHANNEL, QUEUE_HEALTH_FANOUT_CHANNEL, vaultFanoutChannel } from './fanout.constants.js';
import { HealthSseBroadcasterService } from '../../platform/health/services/healthSseBroadcaster.service.js';
import { QueueHealthSseBroadcasterService } from '../../platform/queue-health/services/queueHealthSseBroadcaster.service.js';
import { QueueHealthStateService } from '../../platform/queue-health/services/queueHealthState.service.js';
import { VaultEventBusService } from '../../orgVault/services/vaultEventBus.service.js';

let container: StartedTestContainer;
let url: string;
let opened: Redis[] = [];
let buses: RedisFanoutBus[] = [];
let orgSeq = 0;

/** One simulated pod's fan-out bus: two dedicated connections, as in SharedModule. */
function bus(): RedisFanoutBus {
  const publisher = new Redis(url, { maxRetriesPerRequest: null });
  const subscriber = new Redis(url, { maxRetriesPerRequest: null });
  opened.push(publisher, subscriber);
  const b = new RedisFanoutBus(publisher, subscriber);
  buses.push(b);
  return b;
}

/** A general-purpose client, standing in for SHARED_REDIS_CLIENT. */
function kv(): Redis {
  const client = new Redis(url, { maxRetriesPerRequest: null });
  opened.push(client);
  return client;
}

function mockRes(): { write: jest.Mock<boolean, [string]>; writableEnded: boolean } {
  return { write: jest.fn() as jest.Mock<boolean, [string]>, writableEnded: false };
}

/** Poll until `check` passes or the budget runs out — pub/sub delivery is async. */
async function eventually(check: () => void, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      check();
      return;
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

beforeAll(async () => {
  container = await new GenericContainer('redis:7').withExposedPorts(6379).withStartupTimeout(60_000).start();
  url = `redis://${container.getHost()}:${container.getMappedPort(6379)}`;
}, 120_000);

afterAll(async () => {
  await container?.stop();
});

afterEach(() => {
  buses.forEach((b) => b.onApplicationShutdown());
  buses = [];
  for (const c of opened) c.disconnect();
  opened = [];
});

describe('platform health SSE (P2) over real Redis', () => {
  it('delivers a transition published on the leader pod to a broadcaster on another pod', async () => {
    const leader = bus();
    const follower = new HealthSseBroadcasterService(bus());
    follower.onApplicationBootstrap();
    await follower.ready;

    const seen: HealthTransitionDTO[] = [];
    follower.subject$.subscribe((t) => seen.push(t));

    const transition: HealthTransitionDTO = { id: 'h1', entityId: 'postgres-primary', fromStatus: 'up', toStatus: 'down', atTs: '2026-08-02T00:00:00.000Z', errorSummary: 'econnrefused' };
    await leader.publish(HEALTH_TRANSITIONS_FANOUT_CHANNEL, transition);

    await eventually(() => expect(seen).toEqual([transition]));
  });
});

describe('queue health SSE (P3) over real Redis', () => {
  it('delivers a poller frame published on the leader pod to a broadcaster on another pod', async () => {
    const leader = bus();
    const follower = new QueueHealthSseBroadcasterService(bus());
    follower.onApplicationBootstrap();
    await follower.ready;

    const seen: QueueHealthEventDTO[] = [];
    follower.subject$.subscribe((e) => seen.push(e));

    const snapshot: QueueHealthSnapshotDTO = { queues: [], workers: [], wedgedCount: 0, recentFailures: [], unavailable: { queues: false, workers: false, recentFailures: false }, generatedAt: '2026-08-02T00:00:00.000Z' };
    await leader.publish(QUEUE_HEALTH_FANOUT_CHANNEL, { type: 'snapshot', at: snapshot.generatedAt, snapshot } satisfies QueueHealthEventDTO);

    await eventually(() => expect(seen.map((e) => e.type)).toEqual(['snapshot']));
  });

  // The half of P3 that is not a channel: the cold-GET fallback must read the
  // leader's snapshot from a pod that never polled.
  it('serves the leader’s cached snapshot from a pod that never polled', async () => {
    const leaderState = new QueueHealthStateService(kv());
    const followerState = new QueueHealthStateService(kv());

    const snapshot: QueueHealthSnapshotDTO = {
      queues: [],
      workers: [{ workerId: 'w1', queue: 'runs-default', version: '0.42.1', startedAt: 'iso', state: 'idle', currentJob: null }],
      wedgedCount: 0,
      recentFailures: [],
      unavailable: { queues: false, workers: false, recentFailures: false },
      generatedAt: '2026-08-02T00:00:00.000Z',
    };
    await leaderState.setLatest(snapshot);

    await expect(followerState.getLatest()).resolves.toEqual(snapshot);
  });
});

describe('org vault SSE (P4) over real Redis', () => {
  it('delivers rotation progress from the pod running the rotation to a wizard on another pod', async () => {
    const orgId = `org-int-${orgSeq++}`;
    const rotatingPod = new VaultEventBusService(bus());
    const wizardPod = new VaultEventBusService(bus());

    const res = mockRes();
    wizardPod.subscribe(orgId, res as unknown as Response);
    // Wait out the SUBSCRIBE ack — pub/sub has no backlog, so a frame published
    // before it lands is genuinely lost (that is the contract the poll backstop
    // exists for), and racing it here would make the test flaky rather than wrong.
    await new Promise((r) => setTimeout(r, 300));

    rotatingPod.publish(orgId, 'rotation.progress', { operationId: 'op-1', rewrapped: 10, total: 100 });

    await eventually(() => {
      expect(res.write).toHaveBeenCalledTimes(1);
      expect(res.write.mock.calls[0][0]).toContain('event: rotation.progress');
    });

    await wizardPod.onApplicationShutdown();
    await rotatingPod.onApplicationShutdown();
  });

  it('replays another pod’s events on reconnect, from a buffer fed by the subscription', async () => {
    const orgId = `org-int-${orgSeq++}`;
    const rotatingPod = new VaultEventBusService(bus());
    const wizardPod = new VaultEventBusService(bus());

    const first = mockRes();
    wizardPod.subscribe(orgId, first as unknown as Response);
    await new Promise((r) => setTimeout(r, 300));

    const e1 = rotatingPod.publish(orgId, 'rotation.progress', { step: 1 });
    const e2 = rotatingPod.publish(orgId, 'rotation.progress', { step: 2 });
    await eventually(() => expect(first.write).toHaveBeenCalledTimes(2));

    // Wizard drops and reconnects to the same pod inside the retention window.
    wizardPod.unsubscribe(orgId, first as unknown as Response);
    const reconnected = mockRes();
    wizardPod.subscribe(orgId, reconnected as unknown as Response, e1.id);

    expect(reconnected.write).toHaveBeenCalledTimes(1);
    expect(reconnected.write.mock.calls[0][0]).toContain(`id: ${e2.id}`);

    await wizardPod.onApplicationShutdown();
    await rotatingPod.onApplicationShutdown();
  });

  it('does not deliver one org’s events to a wizard subscribed to another org', async () => {
    const orgA = `org-int-${orgSeq++}`;
    const orgB = `org-int-${orgSeq++}`;
    const rotatingPod = new VaultEventBusService(bus());
    const wizardPod = new VaultEventBusService(bus());

    const resB = mockRes();
    wizardPod.subscribe(orgB, resB as unknown as Response);
    await new Promise((r) => setTimeout(r, 300));

    rotatingPod.publish(orgA, 'rotation.progress', { step: 1 });
    await new Promise((r) => setTimeout(r, 400));

    expect(resB.write).not.toHaveBeenCalled();
    expect(wizardPod.localSubscriberCount(orgA)).toBe(0);

    await wizardPod.onApplicationShutdown();
    await rotatingPod.onApplicationShutdown();
  });

  it('never puts recovery share material on the per-org channel', async () => {
    const orgId = `org-int-${orgSeq++}`;
    const rotatingPod = new VaultEventBusService(bus());
    const observer = bus();

    const raw: unknown[] = [];
    const sub = observer.subscribe(vaultFanoutChannel(orgId), (p: unknown) => raw.push(p));
    await sub.ready;

    rotatingPod.publish(orgId, 'rotation.completed', { operationId: 'op-1', shares: ['share-A'], kekVersion: 2 });

    await eventually(() => expect(raw).toHaveLength(1));
    expect(JSON.stringify(raw)).not.toContain('share-A');
    expect(JSON.stringify(raw)).not.toContain('shares');
    expect(JSON.stringify(raw)).toContain('kekVersion');

    sub.unsubscribe();
    await rotatingPod.onApplicationShutdown();
  });
});
