import { FakeRedisZSetStore } from '../../../test-support/fakeRedisZSet.js';
import { SseSlotAccountingService } from './sseSlotAccounting.service.js';
import { SSE_SLOT_KEY_SAFETY_TTL_SECONDS, SSE_SLOT_STALE_AFTER_MS } from './sseSlots.constants.js';

const KEY = 'kf:sse:slots:test:org-1';

function makeService(store: FakeRedisZSetStore): SseSlotAccountingService {
  const svc = new SseSlotAccountingService(store.client());
  // Silence the intentional degrade-path warnings; the assertions below are on
  // behaviour, not log output.
  jest.spyOn((svc as unknown as { logger: { warn: (...a: unknown[]) => void } }).logger, 'warn').mockImplementation(() => {});
  return svc;
}

describe('SseSlotAccountingService', () => {
  let store: FakeRedisZSetStore;
  let svc: SseSlotAccountingService;

  beforeEach(() => {
    store = new FakeRedisZSetStore();
    svc = makeService(store);
  });

  describe('admit', () => {
    it('admits up to the limit and rejects the one past it', async () => {
      for (let i = 0; i < 3; i += 1) {
        const res = await svc.admit(KEY, `conn-${i}`, 3);
        expect(res.admitted).toBe(true);
        expect(res.count).toBe(i + 1);
      }

      const overflow = await svc.admit(KEY, 'conn-3', 3);
      expect(overflow.admitted).toBe(false);
      expect(overflow.count).toBe(3);
    });

    it('does not leave the rejected connection holding a slot', async () => {
      await svc.admit(KEY, 'conn-0', 1);
      await svc.admit(KEY, 'conn-1', 1);

      // The rejected member's own ZADD is undone, so the next admission sees a
      // count of 1 rather than a permanently-inflated 2.
      expect(store.members(KEY)).toEqual(['conn-0']);
      expect(store.count(KEY)).toBe(1);
    });

    it('counts slots claimed by OTHER pods — the whole point of moving off a local counter', async () => {
      // Two services over separate clients, one shared store: two pods, one Redis.
      const podA = makeService(store);
      const podB = makeService(store);

      expect((await podA.admit(KEY, 'a-1', 2)).admitted).toBe(true);
      expect((await podB.admit(KEY, 'b-1', 2)).admitted).toBe(true);

      // Pre-B3 this third connection was admitted: each pod counted only its own.
      const third = await podB.admit(KEY, 'b-2', 2);
      expect(third.admitted).toBe(false);
    });

    it('prunes slots whose heartbeat went stale, so a crashed pod self-heals', async () => {
      // A pod SIGKILLed mid-stream never runs release(); its members must age out.
      store.put(KEY, 'crashed-1', Date.now() - SSE_SLOT_STALE_AFTER_MS - 1);
      store.put(KEY, 'crashed-2', Date.now() - SSE_SLOT_STALE_AFTER_MS - 1);

      const res = await svc.admit(KEY, 'fresh', 2);

      expect(res.admitted).toBe(true);
      expect(store.members(KEY)).toEqual(['fresh']);
    });

    it('does NOT prune a slot still within the staleness window', async () => {
      // Negative control for the test above: if the prune boundary were wrong,
      // the self-healing test would pass while live connections got evicted.
      store.put(KEY, 'live', Date.now() - Math.floor(SSE_SLOT_STALE_AFTER_MS / 2));

      const res = await svc.admit(KEY, 'fresh', 2);

      expect(res.admitted).toBe(true);
      expect(store.members(KEY).sort()).toEqual(['fresh', 'live']);
    });

    it('applies the safety TTL to the key on every admission', async () => {
      await svc.admit(KEY, 'conn-0', 3);
      expect(store.expires).toEqual([{ key: KEY, ttlSeconds: SSE_SLOT_KEY_SAFETY_TTL_SECONDS }]);
    });

    it('fails OPEN when Redis is unreachable', async () => {
      store.failing = true;

      const res = await svc.admit(KEY, 'conn-0', 0);

      // limit=0 would reject every connection if the cap were applied — proving
      // the fail-open is what admitted this one, not a permissive limit.
      expect(res).toEqual({ admitted: true, count: -1 });
    });

    it('fails OPEN when the MULTI succeeds but ZCARD errors', async () => {
      // A per-command error inside a successful MULTI does not reject, so a
      // caller that only try/catches would read `undefined` as a count of zero
      // and silently disable the cap in the other direction.
      store.zcardErrors = true;

      const res = await svc.admit(KEY, 'conn-0', 0);

      expect(res).toEqual({ admitted: true, count: -1 });
    });

    it('re-admitting the SAME member does not consume a second slot', async () => {
      // The agent-dispatch site keys members by agentId precisely so a
      // reconnect replaces its own entry rather than adding one.
      await svc.admit(KEY, 'agent-1', 1);
      const reconnect = await svc.admit(KEY, 'agent-1', 1);

      expect(reconnect.admitted).toBe(true);
      expect(reconnect.count).toBe(1);
      expect(store.count(KEY)).toBe(1);
    });
  });

  describe('touch', () => {
    it('refreshes the score so the slot survives the next prune', async () => {
      store.put(KEY, 'conn-0', Date.now() - SSE_SLOT_STALE_AFTER_MS - 1);

      await svc.touch(KEY, 'conn-0');
      await svc.admit(KEY, 'other', 5);

      expect(store.members(KEY).sort()).toEqual(['conn-0', 'other']);
    });

    it('never rejects when Redis is unreachable', async () => {
      store.failing = true;
      await expect(svc.touch(KEY, 'conn-0')).resolves.toBeUndefined();
    });
  });

  describe('liveMembers', () => {
    it('reports the members another pod is holding', async () => {
      store.put(KEY, 'agent-a', Date.now());
      store.put(KEY, 'agent-b', Date.now());

      await expect(svc.liveMembers(KEY)).resolves.toEqual(new Set(['agent-a', 'agent-b']));
    });

    it('omits a member whose heartbeat is past the staleness window', async () => {
      store.put(KEY, 'agent-live', Date.now());
      store.put(KEY, 'agent-dead', Date.now() - SSE_SLOT_STALE_AFTER_MS - 1_000);

      await expect(svc.liveMembers(KEY)).resolves.toEqual(new Set(['agent-live']));
    });

    it('returns an empty set for a key nobody holds', async () => {
      await expect(svc.liveMembers(KEY)).resolves.toEqual(new Set());
    });

    it('returns null — NOT an empty set — when Redis is unreadable', async () => {
      // The distinction is the whole contract: the agent-dispatch offline sweep
      // fails runs based on absence, so "nobody is connected" and "we could not
      // find out" must never look the same.
      store.put(KEY, 'agent-a', Date.now());
      store.failing = true;

      await expect(svc.liveMembers(KEY)).resolves.toBeNull();
    });

    it('does not prune — reading liveness must not mutate shared accounting state', async () => {
      store.put(KEY, 'agent-dead', Date.now() - SSE_SLOT_STALE_AFTER_MS - 1_000);

      await svc.liveMembers(KEY);

      expect(store.members(KEY)).toEqual(['agent-dead']);
    });
  });

  describe('release', () => {
    it('frees the slot for the next connection', async () => {
      await svc.admit(KEY, 'conn-0', 1);
      expect((await svc.admit(KEY, 'conn-1', 1)).admitted).toBe(false);

      await svc.release(KEY, 'conn-0');

      expect((await svc.admit(KEY, 'conn-1', 1)).admitted).toBe(true);
    });

    it('is idempotent — a double release never frees someone else’s slot', async () => {
      await svc.admit(KEY, 'conn-0', 2);
      await svc.admit(KEY, 'conn-1', 2);

      await svc.release(KEY, 'conn-0');
      await svc.release(KEY, 'conn-0');

      expect(store.members(KEY)).toEqual(['conn-1']);
    });

    it('never rejects when Redis is unreachable — it runs from `finally` blocks', async () => {
      store.failing = true;
      await expect(svc.release(KEY, 'conn-0')).resolves.toBeUndefined();
    });
  });
});
