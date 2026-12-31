import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { internalHmacCanonicalStringV2 } from '@kineticflux/shared-dto/network';
import type { PollFunction, PollMessage, StreamFunction } from '@kineticflux/shared-dto/runner-contracts/trigger-types';
import { WebSocket, WebSocketServer } from 'ws';
import { TriggerMessageMemory } from './triggerMessageMemory.js';
import { Test } from '@nestjs/testing';
import { RemoteTriggersClientService, TRIGGERS_WS_PATH } from './remoteTriggersClient.service.js';

function verifyUpgrade(req: http.IncomingMessage, token: string): boolean {
  const auth = req.headers['authorization'];
  if (typeof auth !== 'string' || auth !== `Bearer ${token}`) return false;
  const sig = req.headers['x-internal-signature'];
  const ts = req.headers['x-internal-timestamp'];
  const nonce = req.headers['x-internal-nonce'];
  const ver = req.headers['x-internal-sig-version'];
  if (typeof sig !== 'string' || typeof ts !== 'string' || typeof nonce !== 'string' || ver !== '2') return false;
  const bodyHash = createHash('sha256').update('').digest('hex');
  const expected = createHmac('sha256', token)
    .update(internalHmacCanonicalStringV2('GET', TRIGGERS_WS_PATH, ts, nonce, bodyHash))
    .digest('hex');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function wireBody(body: unknown): { bytes: number; cost: number; text: string } | undefined {
  const text = JSON.stringify(body) as string | undefined;
  return text === undefined ? undefined : { bytes: text.length, cost: 2 * text.length, text };
}

interface MockServer {
  url: string;
  port: number;
  close: () => Promise<void>;
  forceCutActive: () => void;
}

async function startMockTriggersServer(opts: { token: string; pollFn?: PollFunction; streamFn?: StreamFunction; cutBeforeMessage?: boolean }): Promise<MockServer> {
  const sockets = new Set<WebSocket>();
  const httpServer = http.createServer();
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (req, socket, head) => {
    if (!verifyUpgrade(req, opts.token)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
  });

  wss.on('connection', (ws) => {
    sockets.add(ws);
    const pending = new Map<string, { resolve: () => void; reject: (e: Error) => void; deliveryLimit?: () => Promise<number | undefined> }>();
    const abort = new AbortController();
    let seq = 0;
    let streamStop: (() => Promise<void>) | null = null;

    ws.on('close', () => {
      sockets.delete(ws);
      abort.abort();
      for (const p of pending.values()) p.reject(new Error('Connection closed'));
      pending.clear();
      if (streamStop) void streamStop().catch(() => undefined);
    });

    const call = (frame: Record<string, unknown>, deliveryLimit?: () => Promise<number | undefined>): Promise<void> =>
      new Promise((resolve, reject) => {
        if (ws.readyState !== WebSocket.OPEN) {
          reject(new Error('Connection closed'));
          return;
        }
        const callId = `c-${++seq}`;
        pending.set(callId, { resolve, reject, deliveryLimit });
        ws.send(JSON.stringify({ ...frame, callId }));
      });

    ws.on('message', (data) => {
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : Array.isArray(data) ? Buffer.concat(data).toString('utf8') : Buffer.from(data).toString('utf8');
      const msg = JSON.parse(text) as Record<string, unknown>;
      if (msg['type'] === 'ack') {
        pending.get(String(msg['callId']))?.resolve();
        pending.delete(String(msg['callId']));
        return;
      }
      if (msg['type'] === 'nack') {
        const wireErr = msg['error'] as { message: string; stopBatch?: boolean };
        const err = new Error(wireErr.message) as Error & { stopBatch?: boolean };
        if (wireErr.stopBatch) err.stopBatch = true;
        pending.get(String(msg['callId']))?.reject(err);
        pending.delete(String(msg['callId']));
        return;
      }
      if (msg['type'] === 'delivery_limit_req') {
        const entry = pending.get(String(msg['callId']));
        const reqId = String(msg['reqId']);
        if (!entry?.deliveryLimit) {
          ws.send(JSON.stringify({ type: 'delivery_limit_res', reqId, value: null }));
          return;
        }
        void entry.deliveryLimit().then((v) => {
          const encoded = v === undefined ? null : v === Number.POSITIVE_INFINITY ? 'infinity' : v;
          ws.send(JSON.stringify({ type: 'delivery_limit_res', reqId, value: encoded }));
        });
        return;
      }
      if (msg['type'] === 'abort') {
        abort.abort();
        return;
      }
      if (msg['type'] === 'stop_stream') {
        void (streamStop ? streamStop() : Promise.resolve()).finally(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'stream_stopped' }));
            ws.close(1000);
          }
        });
        return;
      }
      if (msg['type'] === 'start_poll' && opts.pollFn) {
        if (opts.cutBeforeMessage) {
          ws.terminate();
          return;
        }
        void opts
          .pollFn(msg['trigger'] as Parameters<PollFunction>[0], msg['creds'], {
            signal: abort.signal,
            cursor: msg['cursor'] as string | undefined,
            receiveForMs: Number(msg['receiveForMs']),
            oneAtATime: msg['oneAtATime'] as boolean | undefined,
            maxWaitSeconds: msg['maxWaitSeconds'] as number | undefined,
            onMessage: (m: PollMessage) =>
              call(
                {
                  type: 'on_message',
                  message: { id: m.id, body: wireBody(m.body), metadata: m.metadata, deliveries: m.deliveries, hasDeliveryLimit: Boolean(m.deliveryLimit) },
                },
                m.deliveryLimit,
              ),
            onNotHandedOver: (m: PollMessage, reason: string) =>
              call(
                {
                  type: 'on_not_handed_over',
                  message: { id: m.id, body: wireBody(m.body), metadata: m.metadata, deliveries: m.deliveries, hasDeliveryLimit: Boolean(m.deliveryLimit) },
                  reason,
                },
                m.deliveryLimit,
              ),
          })
          .then(
            (res) => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'poll_result', messages: res.messages, nextCursor: res.nextCursor }));
                ws.close(1000);
              }
            },
            (err: unknown) => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'poll_error', error: { message: err instanceof Error ? err.message : String(err) } }));
                ws.close(1000);
              }
            },
          );
      }
      if (msg['type'] === 'start_stream' && opts.streamFn) {
        void opts
          .streamFn(msg['trigger'] as Parameters<StreamFunction>[0], msg['creds'], {
            signal: abort.signal,
            onMessage: (m: PollMessage) => call({ type: 'on_message', message: { id: m.id, body: wireBody(m.body), metadata: m.metadata, deliveries: m.deliveries } }),
            ...(msg['hasOnRefused']
              ? {
                  onRefused: (m: PollMessage, reason: string) => call({ type: 'on_refused', message: { id: m.id, body: wireBody(m.body), metadata: m.metadata }, reason }),
                }
              : {}),
          })
          .then(
            (sess) => {
              streamStop = () => sess.stop();
              ws.send(JSON.stringify({ type: 'stream_started' }));
              void sess.done.then(
                () => {
                  if (ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({ type: 'stream_stopped' }));
                    ws.close(1000);
                  }
                },
                (err: unknown) => {
                  if (ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({ type: 'stream_crashed', error: { message: err instanceof Error ? err.message : String(err) } }));
                    ws.close(1000);
                  }
                },
              );
            },
            (err: unknown) => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'stream_start_error', error: { message: err instanceof Error ? err.message : String(err) } }));
                ws.close(1000);
              }
            },
          );
      }
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = (httpServer.address() as { port: number }).port;
  return {
    url: `ws://127.0.0.1:${port}`,
    port,
    forceCutActive: () => {
      for (const s of sockets) s.terminate();
    },
    close: async () => {
      for (const s of sockets) s.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => httpServer.close(() => r()));
    },
  };
}

interface Frame {
  type: string;
  callId?: string;
  error?: unknown;
}

/** One connection of a mode whose frames the test writes itself. */
async function scripted(run: (ws: WebSocket, frame: Frame) => void): Promise<{ url: string; close: () => Promise<void> }> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.once('listening', r));
  wss.on('connection', (ws) => ws.on('message', (data) => run(ws, JSON.parse((data as Buffer).toString()) as Frame)));
  return {
    url: `ws://127.0.0.1:${(wss.address() as { port: number }).port}`,
    close: async () => {
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
    },
  };
}

describe('RemoteTriggersClientService', () => {
  const sqs = { vendor: 'sqs', componentName: 'sqs-receive-messages', config: { organizationId: 'org-1' } };
  const CALL = '00000000-0000-4000-8000-000000000001';
  const poll = (client: RemoteTriggersClientService, over: Partial<Parameters<PollFunction>[2]> = {}) =>
    client.createPollFunction('sqs', 'sqs-receive-messages')(sqs, {}, { signal: new AbortController().signal, onMessage: async () => {}, onNotHandedOver: async () => {}, receiveForMs: 5000, ...over });

  it('can be built by Nest, without options', async () => {
    const module = await Test.createTestingModule({ providers: [RemoteTriggersClientService] }).compile();
    expect(module.get(RemoteTriggersClientService)).toBeInstanceOf(RemoteTriggersClientService);
  });

  it('asks for a body that is not small once there is memory for it, and keeps that until the run exists', async () => {
    const memory = new TriggerMessageMemory(240 * 1024 * 1024);
    const text = JSON.stringify({ text: 'ö'.repeat(5 * 1024 * 1024) });
    const srv = await scripted((ws, frame) => {
      if (frame.type === 'start_poll') ws.send(JSON.stringify({ type: 'on_message', callId: CALL, message: { id: 'big', body: { bytes: Buffer.byteLength(text), cost: 40 * 1024 * 1024 } } }));
      if (frame.type === 'body_req') ws.send(Buffer.concat([Buffer.from(frame.callId ?? ''), Buffer.from(text)]));
      if (frame.type === 'ack') ws.send(JSON.stringify({ type: 'poll_result', messages: [] }));
    });
    try {
      let got: unknown;
      let held = 0;
      await poll(new RemoteTriggersClientService({ baseUrl: srv.url, token: 't', memory }), {
        onMessage: (m) => {
          got = m.body;
          held = memory.state.cost;
          return Promise.resolve();
        },
      });
      expect(JSON.stringify(got) === text).toBe(true);
      expect(held).toBe(40 * 1024 * 1024);
      expect(memory.state).toEqual({ held: 0, waiting: 0, cost: 0 });
    } finally {
      await srv.close();
    }
  });

  it('refuses a body that is too large for this process without asking for it', async () => {
    const seen: Frame[] = [];
    const srv = await scripted((ws, frame) => {
      seen.push(frame);
      if (frame.type === 'start_poll') ws.send(JSON.stringify({ type: 'on_message', callId: CALL, message: { id: 'huge', body: { bytes: 100 * 1024 * 1024, cost: 900 * 1024 * 1024 } } }));
      if (frame.type === 'nack') ws.send(JSON.stringify({ type: 'poll_result', messages: [] }));
    });
    try {
      await poll(new RemoteTriggersClientService({ baseUrl: srv.url, token: 't', memory: new TriggerMessageMemory(240 * 1024 * 1024) }));
      expect(seen.map((f) => f.type)).toEqual(['start_poll', 'nack']);
      expect(seen[1].error).toMatchObject({ code: 'MESSAGE_REFUSED', message: expect.stringContaining('too large to start a run') as unknown });
    } finally {
      await srv.close();
    }
  });

  it('takes BUSY for a poll without messages', async () => {
    const srv = await scripted((ws) => ws.send(JSON.stringify({ type: 'poll_error', error: { message: 'full', code: 'BUSY' } })));
    try {
      await expect(poll(new RemoteTriggersClientService({ baseUrl: srv.url, token: 't' }))).resolves.toEqual({ messages: [] });
    } finally {
      await srv.close();
    }
  });

  it('refuses plain ws:// to non-loopback hosts and missing token (no fallback)', async () => {
    const clientNoAuth = new RemoteTriggersClientService({ baseUrl: 'wss://triggers.internal.example', token: '' });
    const prevSvc = process.env.SVC_INTERNAL_TOKEN;
    const prevProbe = process.env.PROBE_INTERNAL_TOKEN;
    process.env.SVC_INTERNAL_TOKEN = 'svc-secret';
    process.env.PROBE_INTERNAL_TOKEN = 'probe-secret';
    delete process.env.TRIGGERS_INTERNAL_TOKEN;
    try {
      await expect(
        clientNoAuth.createPollFunction('sqs', 'sqs-receive-messages')(
          { vendor: 'sqs', componentName: 'sqs-receive-messages', config: {} },
          {},
          { signal: new AbortController().signal, onMessage: async () => {}, onNotHandedOver: async () => {}, receiveForMs: 5000 },
        ),
      ).rejects.toThrow(/TRIGGERS_INTERNAL_TOKEN/);

      const clientPlain = new RemoteTriggersClientService({ baseUrl: 'ws://triggers.example.com:8091', token: 'trig-secret' });
      await expect(
        clientPlain.createPollFunction('sqs', 'sqs-receive-messages')(
          { vendor: 'sqs', componentName: 'sqs-receive-messages', config: {} },
          {},
          { signal: new AbortController().signal, onMessage: async () => {}, onNotHandedOver: async () => {}, receiveForMs: 5000 },
        ),
      ).rejects.toThrow(/non-loopback/);
    } finally {
      if (prevSvc === undefined) delete process.env.SVC_INTERNAL_TOKEN;
      else process.env.SVC_INTERNAL_TOKEN = prevSvc;
      if (prevProbe === undefined) delete process.env.PROBE_INTERNAL_TOKEN;
      else process.env.PROBE_INTERNAL_TOKEN = prevProbe;
    }
  });

  it('produces identical poll results direct vs over WS (deliveryLimit, onNotHandedOver, stopBatch)', async () => {
    const makePoll = (log: string[]): PollFunction => {
      return async (_cfg, _creds, opts) => {
        await opts.onMessage({ id: 'm1', body: { ok: true }, deliveries: 2, deliveryLimit: () => Promise.resolve(7) });
        log.push('acked:m1');
        await opts.onNotHandedOver({ id: 'm2', body: undefined, deliveries: 1, deliveryLimit: () => Promise.resolve(Number.POSITIVE_INFINITY) }, 'too large');
        log.push('noted:m2');
        try {
          await opts.onMessage({ id: 'm3', body: { ok: true } });
          log.push('acked:m3');
        } catch (err) {
          log.push(`stopBatch:${String((err as { stopBatch?: boolean }).stopBatch === true)}`);
        }
        return { messages: [{ id: 'c1', body: { k: 'v' } }], nextCursor: 'next-1' };
      };
    };

    const runCallbacks = async (fn: PollFunction, log: string[]) => {
      const seen: unknown[] = [];
      const res = await fn(
        { vendor: 'sqs', componentName: 'sqs-receive-messages', config: {} },
        { region: 'us-east-1' },
        {
          signal: new AbortController().signal,
          cursor: 'cur-0',
          receiveForMs: 5000,
          onMessage: async (m) => {
            const lim = m.deliveryLimit ? await m.deliveryLimit() : undefined;
            seen.push({ kind: 'msg', id: m.id, body: m.body, lim });
            if (m.id === 'm3') {
              const e = new Error('blocked') as Error & { stopBatch?: boolean };
              e.stopBatch = true;
              throw e;
            }
          },
          onNotHandedOver: async (m, reason) => {
            const lim = m.deliveryLimit ? await m.deliveryLimit() : undefined;
            seen.push({ kind: 'nho', id: m.id, reason, lim });
          },
        },
      );
      return { res, seen, log };
    };

    const directLog: string[] = [];
    const direct = await runCallbacks(makePoll(directLog), directLog);

    const wsLog: string[] = [];
    const srv = await startMockTriggersServer({ token: 'trig-secret', pollFn: makePoll(wsLog) });
    try {
      const client = new RemoteTriggersClientService({ baseUrl: srv.url, token: 'trig-secret' });
      const remote = await runCallbacks(client.createPollFunction('sqs', 'sqs-receive-messages'), wsLog);
      expect(remote).toEqual(direct);
    } finally {
      await srv.close();
    }
  });

  it('handles connection cut before message, cut before answer (no ack), slow svc, and stop of either side', async () => {
    const token = 'trig-secret';
    // 1) Cut before message arrives
    const srvCutBefore = await startMockTriggersServer({
      token,
      cutBeforeMessage: true,
      pollFn: () => Promise.resolve({ messages: [] }),
    });
    try {
      const client = new RemoteTriggersClientService({ baseUrl: srvCutBefore.url, token });
      await expect(
        client.createPollFunction('sqs', 'sqs-receive-messages')(
          { vendor: 'sqs', componentName: 'sqs-receive-messages', config: {} },
          {},
          { signal: new AbortController().signal, onMessage: async () => {}, onNotHandedOver: async () => {}, receiveForMs: 5000 },
        ),
      ).rejects.toThrow(/closed/i);
    } finally {
      await srvCutBefore.close();
    }

    // 2) Cut before svc answers -> vendor MUST NOT ack
    const acked: string[] = [];
    const srvCutMid = await startMockTriggersServer({
      token,
      pollFn: async (_t, _c, opts) => {
        await opts.onMessage({ id: 'mid', body: { a: 1 } });
        acked.push('mid');
        return { messages: [] };
      },
    });
    const cutRef = () => srvCutMid.forceCutActive();
    try {
      const client = new RemoteTriggersClientService({ baseUrl: srvCutMid.url, token });
      await expect(
        client.createPollFunction('sqs', 'sqs-receive-messages')(
          { vendor: 'sqs', componentName: 'sqs-receive-messages', config: {} },
          {},
          {
            signal: new AbortController().signal,
            receiveForMs: 5000,
            onMessage: async () => {
              cutRef();
              await new Promise((r) => setTimeout(r, 30));
            },
            onNotHandedOver: async () => {},
          },
        ),
      ).rejects.toThrow(/closed/i);
      await new Promise((r) => setTimeout(r, 30));
      expect(acked).toEqual([]);
    } finally {
      await srvCutMid.close();
    }

    // 3) Slow svc kept alive across ping/pong interval
    const slowAcked: string[] = [];
    const srvSlow = await startMockTriggersServer({
      token,
      pollFn: async (_t, _c, opts) => {
        await opts.onMessage({ id: 'slow-1', body: { ok: true } });
        slowAcked.push('slow-1');
        return { messages: [] };
      },
    });
    try {
      const client = new RemoteTriggersClientService({ baseUrl: srvSlow.url, token, pingIntervalMs: 400 });
      await client.createPollFunction('sqs', 'sqs-receive-messages')(
        { vendor: 'sqs', componentName: 'sqs-receive-messages', config: {} },
        {},
        {
          signal: new AbortController().signal,
          receiveForMs: 5000,
          onMessage: async () => {
            await new Promise((r) => setTimeout(r, 1_300));
          },
          onNotHandedOver: async () => {},
        },
      );
      expect(slowAcked).toEqual(['slow-1']);
    } finally {
      await srvSlow.close();
    }
  });

  it('supports stream onMessage/onRefused, graceful stop, crash rejection, and two server processes', async () => {
    const token = 'trig-secret';
    const seen: string[] = [];
    let stopCount = 0;

    const makeStream = (label: string, crashAfterMs?: number): StreamFunction => {
      return (_t, _c, opts) => {
        let resolveDone!: () => void;
        let rejectDone!: (e: Error) => void;
        const done = new Promise<void>((res, rej) => {
          resolveDone = res;
          rejectDone = rej;
        });
        setTimeout(() => {
          void opts.onMessage({ id: `${label}-1`, body: { label } }).then(() => opts.onRefused?.({ id: `${label}-2`, body: undefined }, 'too big'));
          if (crashAfterMs !== undefined) {
            setTimeout(() => rejectDone(new Error(`${label} crashed`)), crashAfterMs);
          }
        }, 15);
        return Promise.resolve({
          done,
          stop: () => {
            stopCount++;
            resolveDone();
            return Promise.resolve();
          },
        });
      };
    };

    const s1 = await startMockTriggersServer({ token, streamFn: makeStream('s1') });
    const s2 = await startMockTriggersServer({ token, streamFn: makeStream('s2', 60) });
    try {
      const c1 = new RemoteTriggersClientService({ baseUrl: s1.url, token });
      const c2 = new RemoteTriggersClientService({ baseUrl: s2.url, token });

      const sess1 = await c1.createStreamFunction('kafka', 'kafka-consume')(
        { vendor: 'kafka', componentName: 'kafka-consume', config: {} },
        {},
        {
          signal: new AbortController().signal,
          onMessage: (m) => {
            seen.push(`msg:${m.id}`);
            return Promise.resolve();
          },
          onRefused: (m, reason) => {
            seen.push(`ref:${m.id}:${reason}`);
            return Promise.resolve();
          },
        },
      );
      const sess2 = await c2.createStreamFunction('kafka', 'kafka-consume')(
        { vendor: 'kafka', componentName: 'kafka-consume', config: {} },
        {},
        {
          signal: new AbortController().signal,
          onMessage: (m) => {
            seen.push(`msg:${m.id}`);
            return Promise.resolve();
          },
          onRefused: (m, reason) => {
            seen.push(`ref:${m.id}:${reason}`);
            return Promise.resolve();
          },
        },
      );

      await expect(sess2.done).rejects.toThrow(/s2 crashed/);
      await new Promise((r) => setTimeout(r, 30));
      await sess1.stop();
      await sess1.stop(); // idempotent
      await sess1.done;
      expect(stopCount).toBeGreaterThanOrEqual(1);
      expect(seen).toEqual(expect.arrayContaining(['msg:s1-1', 'ref:s1-2:too big', 'msg:s2-1', 'ref:s2-2:too big']));
    } finally {
      await s1.close();
      await s2.close();
    }
  });
});
