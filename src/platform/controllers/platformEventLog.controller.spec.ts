import { Test } from '@nestjs/testing';
import type { Response } from 'express';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformEventLogController } from './platformEventLog.controller.js';
import { PlatformEventLogService } from '../services/platformEventLog.service.js';
import { PlatformEventLogStream, PlatformEventLogSseLimitError } from '../services/platformEventLogStream.js';
import type { PlatformRequest } from '../helpers/platformRequest.js';

// ── Fake HTTP helpers ──────────────────────────────────────────────────────────

function fakeResponse(): jest.Mocked<Pick<Response, 'status' | 'end' | 'setHeader' | 'flushHeaders' | 'write'>> & { _statusCode: number } {
  const res = {
    _statusCode: 200,
    status: jest.fn().mockReturnThis(),
    end: jest.fn().mockReturnThis(),
    setHeader: jest.fn().mockReturnThis(),
    flushHeaders: jest.fn().mockReturnThis(),
    write: jest.fn().mockReturnThis(),
  };
  // Capture the status code set by res.status(n).
  res.status.mockImplementation((code: number) => {
    res._statusCode = code;
    return res;
  });
  return res;
}

type CloseListener = () => void;
function fakeRequest(): { on: jest.Mock; _fireClose: () => void; user: { sub: string }; platformRole: string } {
  let closeListener: CloseListener | undefined;
  const req = {
    user: { sub: 'user-1' },
    platformRole: 'PLATFORM_ADMIN',
    on: jest.fn((event: string, cb: CloseListener) => {
      if (event === 'close') closeListener = cb;
    }),
    _fireClose: () => closeListener?.(),
  };
  return req;
}

function fakeConn(onLog?: (fn: (row: unknown) => void) => void, onGap?: (fn: (g: unknown) => void) => void): { onLog: jest.Mock; onGap: jest.Mock; unsubscribe: jest.Mock } {
  return {
    onLog: jest.fn((fn: (row: unknown) => void) => {
      onLog?.(fn);
    }),
    onGap: jest.fn((fn: (g: unknown) => void) => {
      onGap?.(fn);
    }),
    unsubscribe: jest.fn(),
  };
}

// ── Tests ──────────────────────────────────────────────────────────────────────

describe('PlatformEventLogController', () => {
  let ctrl: PlatformEventLogController;
  let svc: { listEvents: jest.Mock };
  let stream: { subscribe: jest.Mock; touch: jest.Mock };

  beforeEach(async () => {
    svc = { listEvents: jest.fn().mockResolvedValue({ items: [], nextCursor: null }) };
    stream = { subscribe: jest.fn(), touch: jest.fn() };

    const mod = await Test.createTestingModule({
      controllers: [PlatformEventLogController],
      providers: [
        { provide: PlatformEventLogService, useValue: svc },
        { provide: PlatformEventLogStream, useValue: stream },
      ],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PlatformAdminGuard)
      .useValue({ canActivate: () => true })
      .compile();

    ctrl = mod.get(PlatformEventLogController);
  });

  it('list passes filters through to service', async () => {
    await ctrl.list({ limit: 10, eventName: 'run.*', organizationId: 'oid' });
    expect(svc.listEvents).toHaveBeenCalledWith(expect.objectContaining({ limit: 10, eventName: 'run.*', organizationId: 'oid' }), expect.any(Date));
  });

  it('list passes limit as number even when received as string', async () => {
    await ctrl.list({ limit: '5' } as unknown as Parameters<typeof ctrl.list>[0]);
    expect(svc.listEvents).toHaveBeenCalledWith(expect.objectContaining({ limit: 5 }), expect.any(Date));
  });

  it('list passes undefined limit when not provided', async () => {
    await ctrl.list({});
    expect(svc.listEvents).toHaveBeenCalledWith(expect.objectContaining({ limit: undefined }), expect.any(Date));
  });

  // ── streamEvents (svc-24-F4) ────────────────────────────────────────────────

  describe('streamEvents', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('returns 429 without flushing headers when the per-user SSE cap is exceeded', async () => {
      // Subscribe BEFORE flushHeaders so a PlatformEventLogSseLimitError can be
      // returned as a real HTTP 429 response, not as an error after headers committed.
      stream.subscribe = jest.fn().mockImplementation(() => {
        throw new PlatformEventLogSseLimitError();
      });

      const res = fakeResponse();
      const req = fakeRequest();

      await ctrl.streamEvents({}, req as unknown as PlatformRequest, res as unknown as Response);

      expect(res._statusCode).toBe(429);
      expect(res.end).toHaveBeenCalled();
      // Headers must NOT have been flushed — doing so commits 200 status.
      expect(res.flushHeaders).not.toHaveBeenCalled();
    });

    it('clears the heartbeat interval and calls conn.unsubscribe() on req close', async () => {
      const conn = fakeConn();
      stream.subscribe = jest.fn().mockReturnValue(conn);

      const res = fakeResponse();
      const req = fakeRequest();

      await ctrl.streamEvents({}, req as unknown as PlatformRequest, res as unknown as Response);

      const clearIntervalSpy = jest.spyOn(global, 'clearInterval');

      req._fireClose();

      expect(conn.unsubscribe).toHaveBeenCalled();
      expect(clearIntervalSpy).toHaveBeenCalled();
    });

    // Guards run once, when the stream opens. The web client connects again with a new token.
    it.each([
      ['with the access token', 60_000, 60_000],
      ['after a quarter of an hour for a token without an end', undefined, 15 * 60_000],
    ])('ends %s (svc-081-04)', async (_name, tokenLeft, endsAfter) => {
      const conn = fakeConn();
      stream.subscribe = jest.fn().mockReturnValue(conn);
      const res = fakeResponse();
      const req = fakeRequest();
      Object.assign(req.user, { exp: tokenLeft && (Date.now() + tokenLeft) / 1000 });

      await ctrl.streamEvents({}, req as unknown as PlatformRequest, res as unknown as Response);
      jest.advanceTimersByTime(endsAfter - 1_000);
      expect(res.end).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1_000);
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(conn.unsubscribe).toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('writes SSE events to the response via onLog', async () => {
      let logWriter: ((row: unknown) => void) | undefined;
      const conn = fakeConn((fn) => {
        logWriter = fn;
      });
      stream.subscribe = jest.fn().mockReturnValue(conn);

      const res = fakeResponse();
      const req = fakeRequest();

      await ctrl.streamEvents({}, req as unknown as PlatformRequest, res as unknown as Response);

      const fakeRow = { eventName: 'flow.created', organizationId: 'org-x', actorUserId: 'u1' };
      logWriter?.(fakeRow);

      expect(res.write).toHaveBeenCalledWith(expect.stringContaining('event: log'));
      expect(res.write).toHaveBeenCalledWith(expect.stringContaining(JSON.stringify(fakeRow)));
    });

    it('writes a heartbeat every 25s', async () => {
      const conn = fakeConn();
      stream.subscribe = jest.fn().mockReturnValue(conn);

      const res = fakeResponse();
      const req = fakeRequest();

      await ctrl.streamEvents({}, req as unknown as PlatformRequest, res as unknown as Response);
      res.write.mockClear();

      await jest.advanceTimersByTimeAsync(25_000);

      expect(res.write).toHaveBeenCalledWith(': keepalive\n\n');
    });

    it('refreshes the cluster-wide slot on the same 25s tick (ADR B3)', async () => {
      const conn = fakeConn();
      stream.subscribe = jest.fn().mockReturnValue(conn);

      const res = fakeResponse();
      const req = fakeRequest();

      await ctrl.streamEvents({}, req as unknown as PlatformRequest, res as unknown as Response);
      expect(stream.touch).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(25_000);

      // Without this the tail's ZSET member goes stale and another pod's next
      // admission prunes a live connection's slot.
      expect(stream.touch).toHaveBeenCalledTimes(1);
      expect(stream.touch).toHaveBeenCalledWith(expect.any(String));
    });

    it('stops refreshing the slot once the client disconnects', async () => {
      const conn = fakeConn();
      stream.subscribe = jest.fn().mockReturnValue(conn);

      const res = fakeResponse();
      const req = fakeRequest();

      await ctrl.streamEvents({}, req as unknown as PlatformRequest, res as unknown as Response);
      req._fireClose();
      await jest.advanceTimersByTimeAsync(25_000 * 3);

      // A heartbeat that outlived the connection would hold the slot open
      // forever, defeating the staleness prune.
      expect(stream.touch).not.toHaveBeenCalled();
    });
  });

  // ── buildPredicate (svc-24-F4) ───────────────────────────────────────────────

  describe('buildPredicate (via streamEvents)', () => {
    it('filters by exact eventName', async () => {
      let subscribedPredicate: ((row: unknown) => boolean) | undefined;
      stream.subscribe = jest.fn().mockImplementation((_connId: string, predicate: (r: unknown) => boolean) => {
        subscribedPredicate = predicate;
        return fakeConn();
      });

      const res = fakeResponse();
      const req = fakeRequest();
      await ctrl.streamEvents({ eventName: 'flow.created' }, req as unknown as PlatformRequest, res as unknown as Response);

      const matchRow = { eventName: 'flow.created', organizationId: 'o1', actorUserId: 'u1', redactionStatus: 'clean' };
      const otherRow = { eventName: 'flow.deleted', organizationId: 'o1', actorUserId: 'u1', redactionStatus: 'clean' };
      expect(subscribedPredicate?.(matchRow)).toBe(true);
      expect(subscribedPredicate?.(otherRow)).toBe(false);
    });

    it('filters by trailing wildcard eventName', async () => {
      let pred: ((row: unknown) => boolean) | undefined;
      stream.subscribe = jest.fn().mockImplementation((_: string, p: (r: unknown) => boolean) => {
        pred = p;
        return fakeConn();
      });

      const res = fakeResponse();
      const req = fakeRequest();
      await ctrl.streamEvents({ eventName: 'flow.*' }, req as unknown as PlatformRequest, res as unknown as Response);

      expect(pred?.({ eventName: 'flow.created', organizationId: 'o', actorUserId: 'u', redactionStatus: 'clean' })).toBe(true);
      expect(pred?.({ eventName: 'run.completed', organizationId: 'o', actorUserId: 'u', redactionStatus: 'clean' })).toBe(false);
    });

    it('filters by redactionStatus CSV', async () => {
      let pred: ((row: unknown) => boolean) | undefined;
      stream.subscribe = jest.fn().mockImplementation((_: string, p: (r: unknown) => boolean) => {
        pred = p;
        return fakeConn();
      });

      const res = fakeResponse();
      const req = fakeRequest();
      await ctrl.streamEvents({ redactionStatus: 'clean,partial' }, req as unknown as PlatformRequest, res as unknown as Response);

      expect(pred?.({ eventName: 'flow.created', organizationId: 'o', actorUserId: 'u', redactionStatus: 'clean' })).toBe(true);
      expect(pred?.({ eventName: 'flow.created', organizationId: 'o', actorUserId: 'u', redactionStatus: 'partial' })).toBe(true);
      expect(pred?.({ eventName: 'flow.created', organizationId: 'o', actorUserId: 'u', redactionStatus: 'redacted' })).toBe(false);
    });

    it('filters by organizationId', async () => {
      let pred: ((row: unknown) => boolean) | undefined;
      stream.subscribe = jest.fn().mockImplementation((_: string, p: (r: unknown) => boolean) => {
        pred = p;
        return fakeConn();
      });

      const res = fakeResponse();
      const req = fakeRequest();
      await ctrl.streamEvents({ organizationId: 'org-target' }, req as unknown as PlatformRequest, res as unknown as Response);

      expect(pred?.({ eventName: 'f', organizationId: 'org-target', actorUserId: 'u', redactionStatus: 'clean' })).toBe(true);
      expect(pred?.({ eventName: 'f', organizationId: 'org-other', actorUserId: 'u', redactionStatus: 'clean' })).toBe(false);
    });
  });
});
