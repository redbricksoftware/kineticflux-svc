// svc/src/agents/controllers/agentStream.controller.spec.ts
import { UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import type { Request, Response } from 'express';
import { Agent, AgentStatusENUM } from '@kineticflux/shared-dto';
import { AgentStreamController } from './agentStream.controller.js';
import { AgentAuthService } from '../services/agentAuth.service.js';
import { AgentDispatcherService } from '../services/agentDispatcher.service.js';
import type { AgentContext } from '../services/agentAuth.service.js';

// ── Fake HTTP helpers ────────────────────────────────────────────────────────

function fakeResponse(): jest.Mocked<Pick<Response, 'status' | 'json' | 'set' | 'flushHeaders' | 'write' | 'end'>> & { _statusCode: number } {
  const res = {
    _statusCode: 200,
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    flushHeaders: jest.fn().mockReturnThis(),
    write: jest.fn().mockReturnThis(),
    end: jest.fn().mockReturnThis(),
  };
  res.status.mockImplementation((code: number) => {
    res._statusCode = code;
    return res;
  });
  return res;
}

type CloseListener = () => void;
function fakeRequest(): { headers: { authorization: string }; ip: string; socket: { remoteAddress: string }; on: jest.Mock; _fireClose: () => void } {
  let closeListener: CloseListener | undefined;
  return {
    headers: { authorization: 'Bearer test-token' },
    ip: '203.0.113.5',
    socket: { remoteAddress: '203.0.113.5' },
    on: jest.fn((event: string, cb: CloseListener) => {
      if (event === 'close') closeListener = cb;
    }),
    _fireClose: () => closeListener?.(),
  };
}

const agentCtx: AgentContext = {
  agentId: 'agent-1',
  organizationId: 'org-1',
  status: AgentStatusENUM.ACTIVE,
  runsMaxConcurrent: 5,
};

describe('AgentStreamController', () => {
  let ctrl: AgentStreamController;
  let auth: { verifyBearer: jest.Mock };
  let dispatcher: { registerConnection: jest.Mock; unregisterConnection: jest.Mock; touchConnection: jest.Mock };
  let agents: { update: jest.Mock };

  beforeEach(async () => {
    auth = { verifyBearer: jest.fn().mockResolvedValue(agentCtx) };
    dispatcher = {
      registerConnection: jest.fn().mockResolvedValue(true),
      unregisterConnection: jest.fn(),
      touchConnection: jest.fn(),
    };
    agents = { update: jest.fn().mockResolvedValue({ affected: 1 }) };

    const mod = await Test.createTestingModule({
      controllers: [AgentStreamController],
      providers: [
        { provide: AgentAuthService, useValue: auth },
        { provide: AgentDispatcherService, useValue: dispatcher },
        { provide: getRepositoryToken(Agent), useValue: agents },
      ],
    }).compile();

    ctrl = mod.get(AgentStreamController);

    // Every successful `stream()` call starts a real 30s setInterval ping
    // timer; without fake timers that leaks across tests (jest warns "worker
    // process has failed to exit gracefully"). Fake timers don't affect
    // Promise/microtask resolution, so the `await Promise.resolve()` calls
    // below still work.
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // SVC-BUG-005 -----------------------------------------------------------

  it('registers with the dispatcher and attaches the close handler even when the connect-metadata write rejects', async () => {
    const dbError = new Error('connection terminated unexpectedly');
    agents.update.mockRejectedValueOnce(dbError);
    const res = fakeResponse();
    const req = fakeRequest();

    await expect(ctrl.stream(req as unknown as Request, res as unknown as Response)).resolves.toBeUndefined();

    // Registration and the close handler must both have happened — the
    // rejected metadata write must not have prevented either.
    expect(dispatcher.registerConnection).toHaveBeenCalledWith('agent-1', 'org-1', 5, res);
    expect(req.on).toHaveBeenCalledWith('close', expect.any(Function));
  });

  it('does not await the connect-metadata write before registering with the dispatcher (fire-and-forget ordering)', async () => {
    // A metadata write that never resolves must not block registration.
    let releaseUpdate: () => void = () => {};
    agents.update.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseUpdate = () => resolve({ affected: 1 });
        }),
    );
    const res = fakeResponse();
    const req = fakeRequest();

    await ctrl.stream(req as unknown as Request, res as unknown as Response);

    expect(dispatcher.registerConnection).toHaveBeenCalled();
    releaseUpdate();
  });

  it('a rejected connect-metadata write is caught and logged, not thrown', async () => {
    const dbError = new Error('boom');
    agents.update.mockRejectedValueOnce(dbError);
    const warnSpy = jest.spyOn(ctrl['logger'], 'warn').mockImplementation(() => undefined);
    const res = fakeResponse();
    const req = fakeRequest();

    await ctrl.stream(req as unknown as Request, res as unknown as Response);
    // Let the fire-and-forget rejection's .catch() microtask run.
    await Promise.resolve();
    await Promise.resolve();

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('boom'));
    warnSpy.mockRestore();
  });

  it('still writes the connect-metadata update with organizationId scoping on the happy path', async () => {
    const res = fakeResponse();
    const req = fakeRequest();

    await ctrl.stream(req as unknown as Request, res as unknown as Response);
    await Promise.resolve();

    expect(agents.update).toHaveBeenCalledWith({ agentId: 'agent-1', organizationId: 'org-1' }, expect.objectContaining({ lastConnectedFromIp: '203.0.113.5' }));
  });

  // Named keepalive ping (roulette 2026-08-12-sseclient-1-1) ----------------

  it('writes a NAMED ping event on the keepalive tick, not only an SSE comment', async () => {
    const res = fakeResponse();
    const req = fakeRequest();

    await ctrl.stream(req as unknown as Request, res as unknown as Response);
    res.write.mockClear();

    jest.advanceTimersByTime(30_000);

    const written = res.write.mock.calls.map((c) => String(c[0])).join('');
    // A comment frame (`: ping`) is provably DISCARDED by the on-prem agent's
    // eventsource@4 client (it builds its parser with no `onComment` handler),
    // so the keepalive MUST carry a named event or an idle-but-healthy agent
    // restart-loops every maxDisconnectWindowMs.
    expect(written).toContain('event: ping\n');
    // eventsource-parser only dispatches when `dataLines > 0` — a named event
    // with no `data:` line is silently dropped, which would be just as deaf as
    // the comment. Pin the data line too.
    expect(written).toMatch(/event: ping\ndata: .+\n\n/);
    expect(dispatcher.touchConnection).toHaveBeenCalledWith('agent-1');
  });

  it('keeps emitting the keepalive on every subsequent tick', async () => {
    const res = fakeResponse();
    const req = fakeRequest();

    await ctrl.stream(req as unknown as Request, res as unknown as Response);
    res.write.mockClear();

    jest.advanceTimersByTime(90_000);

    const pings = res.write.mock.calls.map((c) => String(c[0])).filter((frame) => frame.includes('event: ping\n'));
    expect(pings).toHaveLength(3);
  });

  it('ends the stream of an agent that is no longer let in, and only then (svc-973-05)', async () => {
    const res = fakeResponse();
    await ctrl.stream(fakeRequest() as unknown as Request, res as unknown as Response);
    res.write.mockClear();

    auth.verifyBearer.mockRejectedValueOnce(new Error('database down'));
    await jest.advanceTimersByTimeAsync(30_000);
    expect(res.end).not.toHaveBeenCalled();

    auth.verifyBearer.mockRejectedValue(new UnauthorizedException('organization deleted'));
    await jest.advanceTimersByTimeAsync(30_000);
    expect(auth.verifyBearer).toHaveBeenLastCalledWith('test-token', '203.0.113.5', { bypassCache: true });
    expect(res.write).toHaveBeenLastCalledWith('event: revoked\ndata: {"reason":"organization deleted"}\n\n');
    expect(res.end).toHaveBeenCalledTimes(1);
    // Not by its id alone: the agent may have a newer stream.
    expect(dispatcher.unregisterConnection).toHaveBeenCalledWith('agent-1', res);

    res.write.mockClear();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(res.write).not.toHaveBeenCalled();
  });

  it('writes nothing to a stream that ended while the token was looked up (svc-980-03)', async () => {
    const res = fakeResponse();
    await ctrl.stream(fakeRequest() as unknown as Request, res as unknown as Response);
    auth.verifyBearer.mockImplementation(() => {
      Object.assign(res, { writableEnded: true });
      res.write.mockClear();
      return Promise.reject(new UnauthorizedException('revoked'));
    });
    await jest.advanceTimersByTimeAsync(30_000);
    expect(res.write).not.toHaveBeenCalled();
  });

  it('sends no ping to a stream that has ended while its client is slow to read (svc-980-03)', async () => {
    const res = fakeResponse();
    await ctrl.stream(fakeRequest() as unknown as Request, res as unknown as Response);
    Object.assign(res, { writableEnded: true });
    res.write.mockClear();
    auth.verifyBearer.mockClear();
    dispatcher.touchConnection.mockClear();
    await jest.advanceTimersByTimeAsync(90_000);
    expect(res.write).not.toHaveBeenCalled();
    expect(dispatcher.touchConnection).not.toHaveBeenCalled();
    expect(auth.verifyBearer).not.toHaveBeenCalled();
  });

  it('clears the ping timer and unregisters on req close, independent of the metadata write outcome', async () => {
    agents.update.mockRejectedValueOnce(new Error('boom'));
    const res = fakeResponse();
    const req = fakeRequest();

    await ctrl.stream(req as unknown as Request, res as unknown as Response);
    const clearIntervalSpy = jest.spyOn(global, 'clearInterval');

    req._fireClose();

    expect(clearIntervalSpy).toHaveBeenCalled();
    expect(dispatcher.unregisterConnection).toHaveBeenCalledWith('agent-1', res);
  });

  // Baseline coverage -------------------------------------------------------

  it('returns 401 without flushing headers when the bearer token is missing', async () => {
    const res = fakeResponse();
    const req = fakeRequest();
    req.headers.authorization = '';

    await ctrl.stream(req as unknown as Request, res as unknown as Response);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.flushHeaders).not.toHaveBeenCalled();
  });

  it('answers 503, not 401, when the bearer could not be checked (runner-004-02)', async () => {
    // The agent treats a 401 as a revoked token, drains and exits. A database
    // blip during verification must not do that to every reconnecting agent.
    auth.verifyBearer.mockRejectedValueOnce(new Error('Connection terminated unexpectedly'));
    const res = fakeResponse();

    await ctrl.stream(fakeRequest() as unknown as Request, res as unknown as Response);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.flushHeaders).not.toHaveBeenCalled();
    expect(dispatcher.registerConnection).not.toHaveBeenCalled();
  });

  it('returns 401 without flushing headers when verifyBearer rejects', async () => {
    auth.verifyBearer.mockRejectedValueOnce(new UnauthorizedException('invalid token'));
    const res = fakeResponse();
    const req = fakeRequest();

    await ctrl.stream(req as unknown as Request, res as unknown as Response);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.flushHeaders).not.toHaveBeenCalled();
  });

  it('does not register or attach a close handler when the dispatcher rejects the connection (org cap)', async () => {
    dispatcher.registerConnection.mockResolvedValueOnce(false);
    const res = fakeResponse();
    const req = fakeRequest();

    await ctrl.stream(req as unknown as Request, res as unknown as Response);

    expect(req.on).not.toHaveBeenCalled();
  });
});
