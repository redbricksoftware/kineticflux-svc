import type { Response } from 'express';
import { FakeFanoutHub } from '../../../test-support/fakeFanoutBus.js';
import { vaultFanoutChannel } from '../../shared/eventing/fanout.constants.js';
import { VaultEventBusService } from './vaultEventBus.service.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// SSE writes are single-string chunks (`res.write('id: ...\n...\n\n')`), so the
// write mock's call tuple is [string] — this makes `.mock.calls[i][0]` typed as
// string without a per-access cast. The mock is passed `as unknown as Response`
// at the subscribe boundary, so it need not be a full Response.
function makeMockRes(): { write: jest.Mock<boolean, [string]>; writableEnded: boolean } {
  return {
    write: jest.fn() as jest.Mock<boolean, [string]>,
    writableEnded: false,
  };
}

// Retention default from vaultEventBus.service.ts — the window a slot (and its
// replay buffer) survives after its last subscriber leaves.
const RETENTION_MS = 60_000;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('VaultEventBusService', () => {
  let hub: FakeFanoutHub;
  let svc: VaultEventBusService;

  beforeEach(() => {
    jest.useFakeTimers();
    hub = new FakeFanoutHub();
    svc = new VaultEventBusService(hub.bus());
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  // -------------------------------------------------------------------------
  // 1. Event ids are cluster-unique cursors
  // -------------------------------------------------------------------------

  describe('event ids', () => {
    it('mints a distinct org-vault-prefixed id per event', () => {
      const e1 = svc.publish('org-A', 'test.event', {});
      const e2 = svc.publish('org-A', 'test.event', {});
      const e3 = svc.publish('org-A', 'test.event', {});

      for (const e of [e1, e2, e3]) expect(e.id).toMatch(/^org-vault-[0-9a-f-]{36}$/);
      expect(new Set([e1.id, e2.id, e3.id]).size).toBe(3);
    });

    // The reason the per-org counter had to go: two pods each publishing their
    // first event for an org both minted `org-vault-1`, and replay matches by
    // equality on the FIRST buffer hit — so a colliding id resumes a
    // reconnecting wizard from the wrong point.
    it('never collides across pods publishing for the same org', () => {
      const podB = new VaultEventBusService(hub.bus());

      const a = svc.publish('org-A', 'rotation.progress', {});
      const b = podB.publish('org-A', 'rotation.progress', {});

      expect(a.id).not.toBe(b.id);
    });

    it('mints distinct ids across orgs', () => {
      const a1 = svc.publish('org-A', 'test.event', {});
      const b1 = svc.publish('org-B', 'test.event', {});

      expect(a1.id).not.toBe(b1.id);
    });
  });

  // -------------------------------------------------------------------------
  // 2. Fan-out to all subscribers for the correct org
  // -------------------------------------------------------------------------

  describe('fan-out', () => {
    it('writes to all subscribers of the target org on publish', () => {
      const res1 = makeMockRes();
      const res2 = makeMockRes();

      svc.subscribe('org-A', res1 as unknown as Response);
      svc.subscribe('org-A', res2 as unknown as Response);

      svc.publish('org-A', 'rotation.progress', { operationId: 'op-1', rewrapped: 10, total: 100 });

      expect(res1.write).toHaveBeenCalledTimes(1);
      expect(res2.write).toHaveBeenCalledTimes(1);
    });

    it('does not write to subscribers on an ended response', () => {
      const res = makeMockRes();
      res.writableEnded = true;

      svc.subscribe('org-A', res as unknown as Response);
      svc.publish('org-A', 'rotation.progress', {});

      expect(res.write.mock.calls.length).toBe(0);
    });

    it('publishes on the org channel rather than writing locally', () => {
      svc.publish('org-A', 'rotation.progress', { rewrapped: 1 });

      expect(hub.published.map((p) => p.channel)).toEqual([vaultFanoutChannel('org-A')]);
    });

    // ADR 2026-08-02, P4: the rotation loop runs on whichever pod took the POST
    // while the wizard's EventSource sits on an arbitrary pod. Before the
    // conversion this delivered nothing — a progress bar frozen at 0 %.
    it('delivers to a wizard connected on ANOTHER pod (cross-replica)', () => {
      const podB = new VaultEventBusService(hub.bus());
      const res = makeMockRes();
      podB.subscribe('org-A', res as unknown as Response);

      svc.publish('org-A', 'rotation.progress', { operationId: 'op-1', rewrapped: 10, total: 100 });

      expect(res.write).toHaveBeenCalledTimes(1);
      expect(res.write.mock.calls[0][0]).toContain('event: rotation.progress');
    });

    // Negative control for the test above — a pod that never subscribed for the
    // org opens no channel, so the delivery is genuinely going through the bus
    // and not through some object the two services happen to share.
    it('opens no subscription for an org with no local wizard', () => {
      svc.publish('org-A', 'rotation.progress', {});

      expect(hub.activeChannels()).not.toContain(vaultFanoutChannel('org-A'));
      expect(svc.localSubscriberCount('org-A')).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // 3. No cross-org fan-out
  // -------------------------------------------------------------------------

  describe('cross-org isolation', () => {
    it('does not deliver org-A events to org-B subscribers', () => {
      const resA = makeMockRes();
      const resB = makeMockRes();

      svc.subscribe('org-A', resA as unknown as Response);
      svc.subscribe('org-B', resB as unknown as Response);

      svc.publish('org-A', 'rotation.progress', {});

      expect(resA.write).toHaveBeenCalledTimes(1);
      expect(resB.write).not.toHaveBeenCalled();
    });

    it('does not replay org-A buffer events to an org-B subscriber', () => {
      const resA = makeMockRes();
      svc.subscribe('org-A', resA as unknown as Response);
      const e1 = svc.publish('org-A', 'rotation.progress', { step: 1 });
      svc.publish('org-A', 'rotation.progress', { step: 2 });

      const resB = makeMockRes();
      // Subscribe to org-B with a lastEventId that matches an org-A event —
      // should still get nothing.
      svc.subscribe('org-B', resB as unknown as Response, e1.id);

      expect(resB.write).not.toHaveBeenCalled();
    });

    it('drops a frame whose orgId does not match the channel it arrived on', () => {
      const res = makeMockRes();
      svc.subscribe('org-A', res as unknown as Response);

      // Only reachable via a mis-published frame; assert we drop rather than
      // hand another tenant's event to an org-A wizard.
      void hub.bus().publish(vaultFanoutChannel('org-A'), {
        id: 'org-vault-forged',
        type: 'rotation.progress',
        orgId: 'org-B',
        timestamp: new Date().toISOString(),
        data: {},
      });

      expect(res.write).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // 4. Last-Event-ID replay
  // -------------------------------------------------------------------------

  describe('Last-Event-ID replay', () => {
    it('replays events that occurred after the matching lastEventId', () => {
      const anchor = makeMockRes();
      svc.subscribe('org-A', anchor as unknown as Response);
      const e1 = svc.publish('org-A', 'rotation.progress', { step: 1 });
      const e2 = svc.publish('org-A', 'rotation.progress', { step: 2 });
      const e3 = svc.publish('org-A', 'rotation.progress', { step: 3 });

      const res = makeMockRes();
      svc.subscribe('org-A', res as unknown as Response, e1.id);

      expect(res.write).toHaveBeenCalledTimes(2);
      const calls = res.write.mock.calls.map((c) => c[0]);
      expect(calls[0]).toContain(`id: ${e2.id}`);
      expect(calls[1]).toContain(`id: ${e3.id}`);
    });

    // The replay half of the P4 fix: the buffer is fed FROM the subscription, so
    // it holds events published by any pod, not just this one. Previously a
    // wizard reconnecting to a pod that had not run the rotation replayed
    // nothing at all.
    it('replays events published by another pod', () => {
      const podA = new VaultEventBusService(hub.bus());
      const podB = svc;

      const held = makeMockRes();
      podB.subscribe('org-A', held as unknown as Response);
      const e1 = podA.publish('org-A', 'rotation.progress', { step: 1 });
      const e2 = podA.publish('org-A', 'rotation.progress', { step: 2 });

      const reconnected = makeMockRes();
      podB.subscribe('org-A', reconnected as unknown as Response, e1.id);

      expect(reconnected.write).toHaveBeenCalledTimes(1);
      expect(reconnected.write.mock.calls[0][0]).toContain(`id: ${e2.id}`);
    });

    it('replays nothing when lastEventId is not found in the buffer', () => {
      const anchor = makeMockRes();
      svc.subscribe('org-A', anchor as unknown as Response);
      svc.publish('org-A', 'rotation.progress', {});

      const res = makeMockRes();
      svc.subscribe('org-A', res as unknown as Response, 'org-vault-not-a-real-cursor');

      expect(res.write).not.toHaveBeenCalled();
    });

    it('replays nothing when lastEventId is the last event in the buffer', () => {
      const anchor = makeMockRes();
      svc.subscribe('org-A', anchor as unknown as Response);
      svc.publish('org-A', 'rotation.progress', {});
      const e2 = svc.publish('org-A', 'rotation.progress', {});

      const res = makeMockRes();
      svc.subscribe('org-A', res as unknown as Response, e2.id);

      expect(res.write).not.toHaveBeenCalled();
    });

    it('replays nothing when no lastEventId is provided, then delivers live events', () => {
      const anchor = makeMockRes();
      svc.subscribe('org-A', anchor as unknown as Response);
      svc.publish('org-A', 'rotation.progress', {});
      svc.publish('org-A', 'rotation.progress', {});

      const res = makeMockRes();
      svc.subscribe('org-A', res as unknown as Response);
      expect(res.write).not.toHaveBeenCalled();

      svc.publish('org-A', 'rotation.progress', {});
      expect(res.write).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // 5. Vault SSE is METADATA-ONLY — share material never traverses the stream,
  //    on the live write, the buffered replay, OR the fan-out channel itself,
  //    for ANY event type (V1). Recovery shares are delivered exclusively in the
  //    HTTP response body.
  // -------------------------------------------------------------------------

  describe('vault SSE is metadata-only (shares never on the wire)', () => {
    it('strips shares from the LIVE rotation.completed delivery (the V1 leak fix)', () => {
      const res = makeMockRes();
      svc.subscribe('org-A', res as unknown as Response);

      svc.publish('org-A', 'rotation.completed', {
        operationId: 'op-1',
        shares: ['share-A', 'share-B'],
        threshold: 3,
        totalShares: 5,
        kekVersion: 2,
      });

      expect(res.write).toHaveBeenCalledTimes(1);
      const written = res.write.mock.calls[0][0];
      // Share material must NOT appear in the live wire frame.
      expect(written).not.toContain('share-A');
      expect(written).not.toContain('share-B');
      expect(written).not.toContain('shares');
      // Metadata still flows so the wizard can track the operation.
      expect(written).toContain('kekVersion');
      expect(written).toContain('totalShares');
      expect(written).toContain('threshold');
    });

    // The strip now happens upstream of the wire, so share material never even
    // enters the fan-out channel — no pod's buffer can hold it.
    it('never puts share material on the fan-out channel', () => {
      svc.publish('org-A', 'rotation.completed', { operationId: 'op-1', shares: ['share-A'], kekVersion: 2 });

      expect(JSON.stringify(hub.published)).not.toContain('share-A');
      expect(JSON.stringify(hub.published)).not.toContain('shares');
    });

    it('strips shares from the buffered rotation.completed payload on replay', () => {
      const anchor = makeMockRes();
      svc.subscribe('org-A', anchor as unknown as Response);
      const e1 = svc.publish('org-A', 'rotation.progress', {});
      svc.publish('org-A', 'rotation.completed', {
        operationId: 'op-1',
        shares: ['share-A', 'share-B'],
        kekVersion: 2,
      });

      const lateRes = makeMockRes();
      svc.subscribe('org-A', lateRes as unknown as Response, e1.id);

      expect(lateRes.write).toHaveBeenCalledTimes(1);
      const written = lateRes.write.mock.calls[0][0];
      expect(written).not.toContain('share-A');
      expect(written).not.toContain('shares');
      // But should still contain the other fields
      expect(written).toContain('kekVersion');
    });

    it('strips shares from ALL event types, not just rotation.completed (live + replay)', () => {
      const liveRes = makeMockRes();
      svc.subscribe('org-A', liveRes as unknown as Response);
      const anchor = svc.publish('org-A', 'rotation.progress', {});
      svc.publish('org-A', 'recovery.completed', {
        operationId: 'op-1',
        shares: ['share-X'],
        totalShares: 4,
      });

      const liveWritten = liveRes.write.mock.calls[1][0];
      expect(liveWritten).not.toContain('share-X');
      expect(liveWritten).not.toContain('shares');
      expect(liveWritten).toContain('totalShares');

      // Replay for the same event type must also be share-free.
      const lateRes = makeMockRes();
      svc.subscribe('org-A', lateRes as unknown as Response, anchor.id);

      expect(lateRes.write).toHaveBeenCalledTimes(1);
      const written = lateRes.write.mock.calls[0][0];
      expect(written).not.toContain('share-X');
      expect(written).not.toContain('shares');
    });
  });

  // -------------------------------------------------------------------------
  // 6. Heartbeat sent every 30s
  // -------------------------------------------------------------------------

  describe('heartbeat', () => {
    it('sends :heartbeat\\n\\n every 30 seconds', () => {
      const res = makeMockRes();
      svc.subscribe('org-A', res as unknown as Response);

      expect(res.write).not.toHaveBeenCalled();

      jest.advanceTimersByTime(30_000);
      expect(res.write).toHaveBeenCalledTimes(1);
      expect(res.write).toHaveBeenCalledWith(':heartbeat\n\n');

      jest.advanceTimersByTime(30_000);
      expect(res.write).toHaveBeenCalledTimes(2);
    });

    it('calls unsubscribe when heartbeat fires on an ended response', () => {
      const res = makeMockRes();
      svc.subscribe('org-A', res as unknown as Response);

      res.writableEnded = true;
      const unsubscribeSpy = jest.spyOn(svc, 'unsubscribe');

      jest.advanceTimersByTime(30_000);

      expect(unsubscribeSpy).toHaveBeenCalledWith('org-A', res);
      // Should not write to the ended response
      expect(res.write).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // 7. Unsubscribe removes subscriber and clears heartbeat
  // -------------------------------------------------------------------------

  describe('unsubscribe', () => {
    it('removes subscriber so future publishes do not reach it', () => {
      const res = makeMockRes();
      svc.subscribe('org-A', res as unknown as Response);

      svc.unsubscribe('org-A', res as unknown as Response);
      svc.publish('org-A', 'rotation.progress', {});

      expect(res.write).not.toHaveBeenCalled();
    });

    it('clears the heartbeat interval so no more heartbeats are sent', () => {
      const res = makeMockRes();
      svc.subscribe('org-A', res as unknown as Response);

      svc.unsubscribe('org-A', res as unknown as Response);

      jest.advanceTimersByTime(60_000);
      expect(res.write).not.toHaveBeenCalled();
    });

    it('is a no-op when called for an org that was never subscribed to', () => {
      const res = makeMockRes();
      expect(() => svc.unsubscribe('org-never', res as unknown as Response)).not.toThrow();
    });

    it('removes only the specified subscriber, leaving others intact', () => {
      const res1 = makeMockRes();
      const res2 = makeMockRes();

      svc.subscribe('org-A', res1 as unknown as Response);
      svc.subscribe('org-A', res2 as unknown as Response);

      svc.unsubscribe('org-A', res1 as unknown as Response);
      svc.publish('org-A', 'rotation.progress', {});

      expect(res1.write).not.toHaveBeenCalled();
      expect(res2.write).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // 8. Slot lifetime — refcounted per org, with a retention window so the
  //    replay buffer outlives a browser reconnect (~1–3 s).
  // -------------------------------------------------------------------------

  describe('slot lifetime', () => {
    it('opens the org channel on the first subscriber and keeps it while any remain', () => {
      const res1 = makeMockRes();
      const res2 = makeMockRes();
      svc.subscribe('org-A', res1 as unknown as Response);
      svc.subscribe('org-A', res2 as unknown as Response);

      expect(hub.activeChannels()).toEqual([vaultFanoutChannel('org-A')]);

      svc.unsubscribe('org-A', res1 as unknown as Response);
      jest.advanceTimersByTime(RETENTION_MS * 2);
      expect(hub.activeChannels()).toEqual([vaultFanoutChannel('org-A')]);
    });

    it('releases the org channel once the retention window elapses after the last subscriber', () => {
      const res = makeMockRes();
      svc.subscribe('org-A', res as unknown as Response);
      svc.unsubscribe('org-A', res as unknown as Response);

      // Still held through the window — a reconnecting wizard can replay.
      jest.advanceTimersByTime(RETENTION_MS - 1);
      expect(hub.activeChannels()).toContain(vaultFanoutChannel('org-A'));

      jest.advanceTimersByTime(2);
      expect(hub.activeChannels()).not.toContain(vaultFanoutChannel('org-A'));
    });

    it('keeps the populated buffer when a wizard reconnects inside the retention window', () => {
      const first = makeMockRes();
      svc.subscribe('org-A', first as unknown as Response);
      const e1 = svc.publish('org-A', 'rotation.progress', { step: 1 });
      const e2 = svc.publish('org-A', 'rotation.progress', { step: 2 });

      svc.unsubscribe('org-A', first as unknown as Response);
      jest.advanceTimersByTime(3_000); // typical EventSource reconnect delay

      const reconnected = makeMockRes();
      svc.subscribe('org-A', reconnected as unknown as Response, e1.id);

      expect(reconnected.write).toHaveBeenCalledTimes(1);
      expect(reconnected.write.mock.calls[0][0]).toContain(`id: ${e2.id}`);

      // And the cancelled reap must not fire later and drop a live slot.
      jest.advanceTimersByTime(RETENTION_MS * 2);
      expect(hub.activeChannels()).toContain(vaultFanoutChannel('org-A'));
    });

    it('starts from an empty buffer once the retention window has elapsed', () => {
      const first = makeMockRes();
      svc.subscribe('org-A', first as unknown as Response);
      const e1 = svc.publish('org-A', 'rotation.progress', { step: 1 });
      svc.publish('org-A', 'rotation.progress', { step: 2 });

      svc.unsubscribe('org-A', first as unknown as Response);
      jest.advanceTimersByTime(RETENTION_MS + 1);

      const reconnected = makeMockRes();
      svc.subscribe('org-A', reconnected as unknown as Response, e1.id);

      expect(reconnected.write).not.toHaveBeenCalled();
    });

    it('clears heartbeats, reap timers and channel subscriptions on shutdown', async () => {
      const res = makeMockRes();
      svc.subscribe('org-A', res as unknown as Response);

      await svc.onApplicationShutdown();

      expect(hub.activeChannels()).toEqual([]);
      jest.advanceTimersByTime(RETENTION_MS * 2);
      expect(res.write).not.toHaveBeenCalled();
    });

    // The test above shuts down with a LIVE subscriber, so `slot.reapTimer` is
    // null and the `if (slot.reapTimer) clearTimeout(...)` branch in
    // onApplicationShutdown never runs. This one ARMS a pending reap (subscribe
    // then unsubscribe, WITHOUT letting the retention window elapse) and asserts
    // shutdown cancels it — otherwise a dangling setTimeout survives teardown and
    // keeps the process' timer alive past graceful shutdown.
    it('cancels a PENDING reap timer on shutdown so no timer survives teardown', async () => {
      const res = makeMockRes();
      svc.subscribe('org-A', res as unknown as Response);
      // Last subscriber leaves → arms the SLOT_RETENTION_MS reap, but we do NOT
      // advance time, so the reap is still pending when shutdown runs.
      svc.unsubscribe('org-A', res as unknown as Response);

      // Precondition (keeps the assertions below non-vacuous): the reap really is
      // armed. If arming ever broke, this capture would be null/undefined and the
      // cleared-vs-not-cleared distinction would be untestable.
      const slot = (svc as unknown as { slots: Map<string, { reapTimer: NodeJS.Timeout | null }> }).slots.get('org-A');
      expect(slot?.reapTimer).not.toBeNull();
      const reapTimer = slot?.reapTimer;
      expect(jest.getTimerCount()).toBe(1); // exactly the pending reap, heartbeat already cleared

      const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout');
      await svc.onApplicationShutdown();

      // Branch under test: the pending reap timer is cleared …
      expect(clearTimeoutSpy).toHaveBeenCalledWith(reapTimer);
      // … so no timer leaks past shutdown (mutation-verified: dropping the clear
      // in the service leaves this at 1 and reds the test).
      expect(jest.getTimerCount()).toBe(0);

      // Steady state after teardown: the channel is released and stays released
      // even once the (now-cancelled) window would have elapsed.
      expect(hub.activeChannels()).toEqual([]);
      jest.advanceTimersByTime(RETENTION_MS * 2);
      expect(hub.activeChannels()).toEqual([]);

      clearTimeoutSpy.mockRestore();
    });
  });

  // -------------------------------------------------------------------------
  // 9. SSE wire format correctness
  // -------------------------------------------------------------------------

  describe('SSE wire format', () => {
    it('emits id, event, data fields separated by newlines with double-newline terminator', () => {
      const res = makeMockRes();
      svc.subscribe('org-A', res as unknown as Response);

      const event = svc.publish('org-A', 'rotation.progress', { operationId: 'op-1', rewrapped: 150, total: 500 });

      const written = res.write.mock.calls[0][0];
      const lines = written.split('\n');

      expect(lines[0]).toBe(`id: ${event.id}`);
      expect(lines[1]).toBe('event: rotation.progress');
      expect(lines[2]).toMatch(/^data: /);
      expect(lines[3]).toBe('');
      expect(lines[4]).toBe('');

      const parsedData = JSON.parse(lines[2].replace(/^data: /, '')) as Record<string, unknown>;
      expect(parsedData['operationId']).toBe('op-1');
      expect(parsedData['rewrapped']).toBe(150);
      expect(parsedData['total']).toBe(500);
    });

    it('sets the event.orgId field correctly on the returned VaultEvent', () => {
      const event = svc.publish('org-X', 'test.event', { foo: 'bar' });

      expect(event.orgId).toBe('org-X');
      expect(event.type).toBe('test.event');
      expect(event.data).toEqual({ foo: 'bar' });
      expect(event.timestamp).toBeTruthy();
    });

    it('populates operationId from data when present', () => {
      const event = svc.publish('org-A', 'rotation.progress', { operationId: 'op-42', rewrapped: 1 });

      expect(event.operationId).toBe('op-42');
    });

    it('leaves operationId undefined when not present in data', () => {
      const event = svc.publish('org-A', 'test.event', { foo: 'bar' });

      expect(event.operationId).toBeUndefined();
    });
  });
});
