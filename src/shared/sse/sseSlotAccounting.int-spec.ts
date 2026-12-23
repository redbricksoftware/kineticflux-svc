/**
 * Integration tests for `SseSlotAccountingService` against a REAL Redis
 * (testcontainer).
 *
 * The unit spec drives an in-memory ZSET fake, so it pins the accounting
 * ARITHMETIC but proves nothing about the properties this service exists for:
 * that `MULTI` really returns per-command `[err, value]` pairs in the order the
 * commands were queued (the ZCARD slot index the fail-open path reads), that
 * `ZADD` of an existing member genuinely leaves `ZCARD` unchanged (what makes an
 * agent reconnect free), that `ZREMRANGEBYSCORE` with `-inf` prunes on the
 * boundary we assume, and that a slot claimed over one connection is visible to
 * a DIFFERENT connection. Every one of those is a Redis semantic, not ours — a
 * fake that agrees with our reading of the docs would hide a misreading.
 *
 * Each `pod()` here stands in for one svc pod: its own Redis connection, its own
 * service instance; the only shared thing is the Redis instance, exactly as in a
 * deployed cluster.
 *
 * HOW TO RUN (needs Docker; self-contained otherwise — no DB, no Vault):
 *   cd svc && KF_E2E_VAULT=skip NODE_OPTIONS=--experimental-vm-modules NODE_ENV=test \
 *     npx jest --config ./jest-integration.cjs --runTestsByPath src/shared/sse/sseSlotAccounting.int-spec.ts
 *
 * STATUS: WRITTEN-UNEXECUTED as of the B3 landing — the authoring session had no
 * Docker daemon available, same as `redisFanoutBus.int-spec.ts` at B0. Run it in
 * the next Docker window before treating the real-Redis semantics above as
 * verified.
 */
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import { Redis } from 'ioredis';
import { SseSlotAccountingService } from './sseSlotAccounting.service.js';
import { SSE_SLOT_STALE_AFTER_MS } from './sseSlots.constants.js';

let container: StartedTestContainer;
let url: string;
let opened: Redis[] = [];
let keySeq = 0;
let key: string;

/** One simulated pod: a dedicated connection + a service over it. */
function pod(): SseSlotAccountingService {
  const client = new Redis(url, { maxRetriesPerRequest: null });
  opened.push(client);
  return new SseSlotAccountingService(client);
}

beforeAll(async () => {
  container = await new GenericContainer('redis:7').withExposedPorts(6379).withStartupTimeout(60_000).start();
  url = `redis://${container.getHost()}:${container.getMappedPort(6379)}`;
}, 120_000);

afterAll(async () => {
  await container?.stop();
});

beforeEach(() => {
  key = `kf:test:sse:slots:${keySeq++}`;
});

afterEach(() => {
  for (const c of opened) c.disconnect();
  opened = [];
});

describe('SseSlotAccountingService (real Redis)', () => {
  it('counts slots claimed by a DIFFERENT pod — the property the local counter lacked', async () => {
    const podA = pod();
    const podB = pod();

    expect((await podA.admit(key, 'a-1', 2)).admitted).toBe(true);
    expect((await podB.admit(key, 'b-1', 2)).admitted).toBe(true);

    // Pre-B3 this was admitted: each pod counted only its own connections, so
    // the effective cluster cap was N × 2.
    expect((await podB.admit(key, 'b-2', 2)).admitted).toBe(false);
  });

  it('liveMembers sees a connection another pod is holding, and hides one past the staleness window', async () => {
    // The read side of the same cross-pod property: the agent-dispatch offline
    // sweep fails a run only when NO pod is holding its agent's stream, so this
    // must reflect pod B's registration and must NOT reflect a crashed pod's
    // residue. `ZRANGEBYSCORE <staleBefore> +inf` is a Redis semantic, not ours.
    const podA = pod();
    const podB = pod();
    await podB.admit(key, 'agent-on-pod-b', 5);
    const probe = new Redis(url, { maxRetriesPerRequest: null });
    opened.push(probe);
    await probe.zadd(key, Date.now() - SSE_SLOT_STALE_AFTER_MS - 60_000, 'agent-on-dead-pod');

    await expect(podA.liveMembers(key)).resolves.toEqual(new Set(['agent-on-pod-b']));
    // Read-only: the stale member is still there for `admit()` to prune.
    expect(await probe.zcard(key)).toBe(2);
  });

  it('liveMembers returns null on an unusable connection rather than an empty set', async () => {
    const client = new Redis(url, { maxRetriesPerRequest: null, enableOfflineQueue: false });
    opened.push(client);
    const svc = new SseSlotAccountingService(client);
    client.disconnect();

    await expect(svc.liveMembers(key)).resolves.toBeNull();
  });

  it('leaves no residue for a rejected connection', async () => {
    const svc = pod();
    const probe = new Redis(url, { maxRetriesPerRequest: null });
    opened.push(probe);

    await svc.admit(key, 'c-1', 1);
    await svc.admit(key, 'c-2', 1); // rejected

    expect(await probe.zcard(key)).toBe(1);
    expect(await probe.zrange(key, 0, -1)).toEqual(['c-1']);
  });

  it('re-admitting the SAME member does not consume a second slot', async () => {
    // Real ZADD semantics: an existing member's score is updated and cardinality
    // is unchanged. The agent-dispatch site depends on this for reconnects.
    const svc = pod();

    expect((await svc.admit(key, 'agent-1', 1)).admitted).toBe(true);
    const reconnect = await svc.admit(key, 'agent-1', 1);

    expect(reconnect.admitted).toBe(true);
    expect(reconnect.count).toBe(1);
  });

  it('prunes a crashed pod’s stale slots on the next admission from any pod', async () => {
    const crashed = new Redis(url, { maxRetriesPerRequest: null });
    opened.push(crashed);
    // Slots a SIGKILLed pod left behind: scored well outside the staleness window.
    const longAgo = Date.now() - SSE_SLOT_STALE_AFTER_MS - 60_000;
    await crashed.zadd(key, longAgo, 'dead-1', longAgo, 'dead-2');

    const survivor = pod();
    const res = await survivor.admit(key, 'fresh', 2);

    expect(res.admitted).toBe(true);
    expect(await crashed.zrange(key, 0, -1)).toEqual(['fresh']);
  });

  it('does NOT prune a slot still inside the staleness window', async () => {
    // Negative control: if the prune boundary were wrong, the self-healing test
    // above would pass while live connections were evicted from under themselves.
    const probe = new Redis(url, { maxRetriesPerRequest: null });
    opened.push(probe);
    await probe.zadd(key, Date.now() - Math.floor(SSE_SLOT_STALE_AFTER_MS / 2), 'live');

    const svc = pod();
    await svc.admit(key, 'fresh', 5);

    expect((await probe.zrange(key, 0, -1)).sort()).toEqual(['fresh', 'live']);
  });

  it('touch keeps a live connection from being pruned by another pod', async () => {
    const probe = new Redis(url, { maxRetriesPerRequest: null });
    opened.push(probe);
    await probe.zadd(key, Date.now() - SSE_SLOT_STALE_AFTER_MS - 1_000, 'live');

    const owner = pod();
    await owner.touch(key, 'live'); // its heartbeat tick lands first

    const other = pod();
    await other.admit(key, 'fresh', 5);

    expect((await probe.zrange(key, 0, -1)).sort()).toEqual(['fresh', 'live']);
  });

  it('release frees capacity for a connection on another pod', async () => {
    const podA = pod();
    const podB = pod();

    await podA.admit(key, 'a-1', 1);
    expect((await podB.admit(key, 'b-1', 1)).admitted).toBe(false);

    await podA.release(key, 'a-1');

    expect((await podB.admit(key, 'b-1', 1)).admitted).toBe(true);
  });

  it('release is idempotent and never frees another member’s slot', async () => {
    const probe = new Redis(url, { maxRetriesPerRequest: null });
    opened.push(probe);
    const svc = pod();

    await svc.admit(key, 'c-1', 2);
    await svc.admit(key, 'c-2', 2);
    await svc.release(key, 'c-1');
    await svc.release(key, 'c-1');

    expect(await probe.zrange(key, 0, -1)).toEqual(['c-2']);
  });

  it('sets a TTL on the key so a fully idle scope is garbage-collected', async () => {
    const probe = new Redis(url, { maxRetriesPerRequest: null });
    opened.push(probe);
    const svc = pod();

    await svc.admit(key, 'c-1', 2);

    // -1 means "no TTL", -2 "no such key" — either would mean an org that goes
    // idle leaks its ZSET forever.
    expect(await probe.ttl(key)).toBeGreaterThan(0);
  });

  it('fails OPEN when the connection is down rather than blocking the stream', async () => {
    const client = new Redis(url, { maxRetriesPerRequest: null, enableOfflineQueue: false });
    opened.push(client);
    const svc = new SseSlotAccountingService(client);
    client.disconnect();

    // limit=0 would reject every connection if the cap were being applied, so a
    // pass here can only come from the fail-open path.
    await expect(svc.admit(key, 'c-1', 0)).resolves.toEqual({ admitted: true, count: -1 });
    await expect(svc.touch(key, 'c-1')).resolves.toBeUndefined();
    await expect(svc.release(key, 'c-1')).resolves.toBeUndefined();
  });

  it('fails OPEN when the key holds a non-ZSET value (per-command MULTI error)', async () => {
    // A per-command error inside an otherwise-successful MULTI does not reject —
    // it arrives as [err, null] in the ZCARD slot. A caller that only try/catches
    // would read that as a count of zero and silently disable the cap.
    const probe = new Redis(url, { maxRetriesPerRequest: null });
    opened.push(probe);
    await probe.set(key, 'not-a-zset');

    const svc = pod();

    await expect(svc.admit(key, 'c-1', 0)).resolves.toEqual({ admitted: true, count: -1 });
  });

  it('an id that connected again on another pod keeps its slot when the old pod lets go (svc-104-04)', async () => {
    const [old, now] = [pod(), pod()];
    await old.admit(key, 'agent', 1, 'old');
    expect((await now.admit(key, 'agent', 1, 'now')).admitted).toBe(true);
    await old.touch(key, 'agent', 'old');
    await old.release(key, 'agent', 'old');
    expect(await now.liveMembers(key)).toEqual(new Set(['agent']));
    await now.release(key, 'agent', 'now');
    expect(await now.liveMembers(key)).toEqual(new Set());
    // One that Redis forgot the owner of, or that an older version admitted.
    await old.admit(key, 'agent', 1);
    await now.release(key, 'agent', 'now');
    expect(await now.liveMembers(key)).toEqual(new Set());
  });
});
