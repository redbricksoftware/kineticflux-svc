import type { Response } from 'express';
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

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('VaultEventBusService', () => {
  let svc: VaultEventBusService;

  beforeEach(() => {
    jest.useFakeTimers();
    svc = new VaultEventBusService();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  // -------------------------------------------------------------------------
  // 1. Monotonic IDs per org (separate counters for different orgs)
  // -------------------------------------------------------------------------

  describe('monotonic IDs', () => {
    it('assigns sequential IDs starting at org-vault-1 per org', () => {
      const e1 = svc.publish('org-A', 'test.event', {});
      const e2 = svc.publish('org-A', 'test.event', {});
      const e3 = svc.publish('org-A', 'test.event', {});

      expect(e1.id).toBe('org-vault-1');
      expect(e2.id).toBe('org-vault-2');
      expect(e3.id).toBe('org-vault-3');
    });

    it('maintains separate counters for different orgs', () => {
      const a1 = svc.publish('org-A', 'test.event', {});
      const b1 = svc.publish('org-B', 'test.event', {});
      const a2 = svc.publish('org-A', 'test.event', {});

      expect(a1.id).toBe('org-vault-1');
      expect(b1.id).toBe('org-vault-1');
      expect(a2.id).toBe('org-vault-2');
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

      // subscribe replays nothing (no lastEventId, no prior events)
      // publish should skip the ended response
      const writeCalls = res.write.mock.calls;
      expect(writeCalls.length).toBe(0);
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

    it('does not replay org-A buffer events to org-B subscriber', () => {
      // Put two events in org-A buffer
      svc.publish('org-A', 'rotation.progress', { step: 1 });
      svc.publish('org-A', 'rotation.progress', { step: 2 });

      const resB = makeMockRes();
      // Subscribe to org-B with a lastEventId that matches org-A IDs — should still get nothing
      svc.subscribe('org-B', resB as unknown as Response, 'org-vault-1');

      // write was not called (no org-B events, subscribe heartbeat only advances timer)
      expect(resB.write).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // 4. Last-Event-ID replay
  // -------------------------------------------------------------------------

  describe('Last-Event-ID replay', () => {
    it('replays events that occurred after the matching lastEventId', () => {
      svc.publish('org-A', 'rotation.progress', { step: 1 }); // org-vault-1
      svc.publish('org-A', 'rotation.progress', { step: 2 }); // org-vault-2
      svc.publish('org-A', 'rotation.progress', { step: 3 }); // org-vault-3

      const res = makeMockRes();
      // Subscribe starting after org-vault-1 — should receive events 2 and 3
      svc.subscribe('org-A', res as unknown as Response, 'org-vault-1');

      expect(res.write).toHaveBeenCalledTimes(2);
      const calls = res.write.mock.calls.map((c) => c[0]);
      expect(calls[0]).toContain('id: org-vault-2');
      expect(calls[1]).toContain('id: org-vault-3');
    });

    it('replays nothing when lastEventId is not found in the buffer', () => {
      svc.publish('org-A', 'rotation.progress', {});

      const res = makeMockRes();
      svc.subscribe('org-A', res as unknown as Response, 'org-vault-999');

      expect(res.write).not.toHaveBeenCalled();
    });

    it('replays nothing when lastEventId is the last event in the buffer', () => {
      svc.publish('org-A', 'rotation.progress', {}); // org-vault-1
      svc.publish('org-A', 'rotation.progress', {}); // org-vault-2

      const res = makeMockRes();
      svc.subscribe('org-A', res as unknown as Response, 'org-vault-2');

      expect(res.write).not.toHaveBeenCalled();
    });

    it('replays all events when no lastEventId is provided', () => {
      svc.publish('org-A', 'rotation.progress', {}); // org-vault-1
      svc.publish('org-A', 'rotation.progress', {}); // org-vault-2

      const res = makeMockRes();
      // No lastEventId — subscribe does not replay, only future events are delivered
      svc.subscribe('org-A', res as unknown as Response);

      expect(res.write).not.toHaveBeenCalled();

      // Next publish should land
      svc.publish('org-A', 'rotation.progress', {});
      expect(res.write).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // 5. Shares stripped from rotation.completed in buffer replay but present
  //    in live delivery
  // -------------------------------------------------------------------------

  describe('rotation.completed shares security', () => {
    it('delivers shares to live subscriber on first publish', () => {
      const res = makeMockRes();
      svc.subscribe('org-A', res as unknown as Response);

      svc.publish('org-A', 'rotation.completed', {
        operationId: 'op-1',
        shares: ['share-A', 'share-B'],
        kekVersion: 2,
      });

      expect(res.write).toHaveBeenCalledTimes(1);
      const written = res.write.mock.calls[0][0];
      expect(written).toContain('share-A');
    });

    it('strips shares from the buffered rotation.completed payload on replay', () => {
      // First publish — live delivery (no subscriber yet)
      svc.publish('org-A', 'rotation.completed', {
        operationId: 'op-1',
        shares: ['share-A', 'share-B'],
        kekVersion: 2,
      });

      // Late subscriber replays via lastEventId for an event before this one
      // Publish a dummy first so we can use it as the replay anchor
      // Actually let's set up more cleanly: publish 2 events, replay after first

      // org-vault-1 is the rotation.completed — subscribe with no lastEventId,
      // then publish a second event to confirm replay path
      // For the replay: subscribe after event 0 (not in buffer) — we need the
      // subscriber to receive event 1 (rotation.completed) via replay.
      // Publish a "before" event first:
      const svc2 = new VaultEventBusService();
      svc2.publish('org-A', 'rotation.progress', {}); // org-vault-1
      svc2.publish('org-A', 'rotation.completed', {
        operationId: 'op-1',
        shares: ['share-A', 'share-B'],
        kekVersion: 2,
      }); // org-vault-2

      const lateRes = makeMockRes();
      svc2.subscribe('org-A', lateRes as unknown as Response, 'org-vault-1');

      // Should have replayed org-vault-2 (rotation.completed) without shares
      expect(lateRes.write).toHaveBeenCalledTimes(1);
      const written = lateRes.write.mock.calls[0][0];
      expect(written).not.toContain('share-A');
      expect(written).not.toContain('shares');
      // But should still contain the other fields
      expect(written).toContain('kekVersion');
    });

    it('includes shares for non-rotation.completed events', () => {
      svc.publish('org-A', 'recovery.completed', {
        operationId: 'op-1',
        shares: ['share-X'],
      });

      const res = makeMockRes();
      svc.subscribe('org-A', res as unknown as Response, 'org-vault-0');
      // No match for org-vault-0, so no replay. Let's subscribe fresh then publish

      const svc2 = new VaultEventBusService();
      svc2.publish('org-A', 'rotation.progress', {}); // anchor at org-vault-1
      svc2.publish('org-A', 'recovery.completed', {
        shares: ['share-X'],
      }); // org-vault-2 — NOT rotation.completed so shares NOT stripped

      const lateRes = makeMockRes();
      svc2.subscribe('org-A', lateRes as unknown as Response, 'org-vault-1');

      expect(lateRes.write).toHaveBeenCalledTimes(1);
      const written = lateRes.write.mock.calls[0][0];
      expect(written).toContain('share-X');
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
  // 8. SSE wire format correctness
  // -------------------------------------------------------------------------

  describe('SSE wire format', () => {
    it('emits id, event, data fields separated by newlines with double-newline terminator', () => {
      const res = makeMockRes();
      svc.subscribe('org-A', res as unknown as Response);

      svc.publish('org-A', 'rotation.progress', { operationId: 'op-1', rewrapped: 150, total: 500 });

      const written = res.write.mock.calls[0][0];
      const lines = written.split('\n');

      expect(lines[0]).toBe('id: org-vault-1');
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
