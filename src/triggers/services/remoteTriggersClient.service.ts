import { createHash, createHmac, randomBytes } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { internalHmacCanonicalStringV2 } from '@kineticflux/shared-dto/network';
import type { PollFunction, PollMessage, PollOptions, PollResult, StreamFunction, StreamOptions, StreamSession, TriggerPollConfig } from '@kineticflux/shared-dto/runner-contracts/trigger-types';
import { WebSocket } from 'ws';
import { cleanAndCut } from '../../shared/cleanAndCut.js';
import { TriggerMessageMemory } from './triggerMessageMemory.js';

export const TRIGGERS_WS_PATH = '/triggers/ws';
export const TRIGGERS_URL_ENV = 'RUNNER_TRIGGERS_URL';
export const TRIGGERS_TOKEN_ENV = 'TRIGGERS_INTERNAL_TOKEN';
export const DEFAULT_PING_INTERVAL_MS = 15_000;
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
/** A poll function that goes on so long after its abort hangs. The scheduler has given it up by then. */
const GIVE_UP_AFTER_MS = 30_000;
/** Before the body in a binary frame: the id of its call. */
const CALL_ID_BYTES = 36;
const MIN_FRAME_BYTES = 4 * 1024 * 1024;

/** For tests. */
export const REMOTE_TRIGGERS_OPTIONS = Symbol('REMOTE_TRIGGERS_OPTIONS');

interface WireError {
  message: string;
  name?: string;
  code?: string;
  stopBatch?: boolean;
  retryable?: boolean;
  status?: number;
}

/**
 * The text of the JSON of a body. One that is not small comes only when it is asked for (`body_req`),
 * in a binary frame: the id of the call, then the text in UTF-8. `cost`: what parsing makes of it.
 */
interface WireBody {
  bytes: number;
  cost: number;
  text?: string;
}

interface WirePollMessage {
  id: string;
  /** Missing: the message has no body. */
  body?: WireBody;
  metadata?: Record<string, string>;
  deliveries?: number;
  hasDeliveryLimit?: boolean;
}

type WireDeliveryLimit = number | 'infinity' | null;

type ServerFrame =
  | { type: 'on_message'; callId: string; message: WirePollMessage }
  | { type: 'on_not_handed_over'; callId: string; message: WirePollMessage; reason: string }
  | { type: 'on_refused'; callId: string; message: WirePollMessage; reason: string }
  | { type: 'delivery_limit_res'; reqId: string; value: WireDeliveryLimit; error?: WireError }
  | { type: 'poll_result'; messages: PollMessage[]; nextCursor?: string }
  | { type: 'poll_error'; error: WireError }
  | { type: 'stream_started' }
  | { type: 'stream_start_error'; error: WireError }
  | { type: 'stream_stopped' }
  | { type: 'stream_crashed'; error: WireError };

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function sha256Hex(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}

function rawDataToString(data: Buffer | ArrayBuffer | Buffer[]): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function serializeError(err: unknown): WireError {
  if (err instanceof Error) {
    const rec = err as Error & Record<string, unknown>;
    const out: WireError = { message: cleanAndCut(err.message, 2_000), name: err.name.slice(0, 120) };
    if (typeof rec['code'] === 'string') out.code = rec['code'].slice(0, 120);
    if (rec['stopBatch'] === true) out.stopBatch = true;
    if (typeof rec['retryable'] === 'boolean') out.retryable = rec['retryable'];
    if (typeof rec['status'] === 'number' && Number.isFinite(rec['status'])) out.status = rec['status'];
    return out;
  }
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    const rawMsg = typeof rec['message'] === 'string' ? rec['message'] : JSON.stringify(err);
    const out: WireError = { message: cleanAndCut(rawMsg, 2_000) };
    if (typeof rec['name'] === 'string') out.name = rec['name'].slice(0, 120);
    if (typeof rec['code'] === 'string') out.code = rec['code'].slice(0, 120);
    if (rec['stopBatch'] === true) out.stopBatch = true;
    if (typeof rec['retryable'] === 'boolean') out.retryable = rec['retryable'];
    if (typeof rec['status'] === 'number' && Number.isFinite(rec['status'])) out.status = rec['status'];
    return out;
  }
  return { message: cleanAndCut(String(err), 2_000) };
}

function deserializeError(wire: WireError): Error {
  const err = new Error(wire.message) as Error & {
    code?: string;
    stopBatch?: boolean;
    retryable?: boolean;
    status?: number;
  };
  if (wire.name) err.name = wire.name;
  if (wire.code !== undefined) err.code = wire.code;
  if (wire.stopBatch === true) err.stopBatch = true;
  if (wire.retryable !== undefined) err.retryable = wire.retryable;
  if (wire.status !== undefined) err.status = wire.status;
  return err;
}

function decodeDeliveryLimit(value: WireDeliveryLimit): number | undefined {
  if (value === null) return undefined;
  if (value === 'infinity') return Number.POSITIVE_INFINITY;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function resolveWsEndpoint(rawBaseUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawBaseUrl);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  if (parsed.protocol === 'https:') {
    parsed.protocol = 'wss:';
  } else if (parsed.protocol === 'http:') {
    if (!isLoopback) return null;
    parsed.protocol = 'ws:';
  } else if (parsed.protocol === 'ws:') {
    if (!isLoopback) return null;
  } else if (parsed.protocol !== 'wss:') {
    return null;
  }
  parsed.pathname = TRIGGERS_WS_PATH;
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

function signUpgradeHeaders(token: string): Record<string, string> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString('hex');
  const signature = createHmac('sha256', token)
    .update(internalHmacCanonicalStringV2('GET', TRIGGERS_WS_PATH, timestamp, nonce, sha256Hex('')))
    .digest('hex');
  return {
    authorization: `Bearer ${token}`,
    'x-internal-sig-version': '2',
    'x-internal-timestamp': timestamp,
    'x-internal-nonce': nonce,
    'x-internal-signature': signature,
  };
}

interface Waiting<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
}

/** One poll or stream, on a connection of its own. */
interface Call {
  ws: WebSocket;
  organizationId: string | undefined;
  /** Aborted at the end of the poll or stream, and of its connection. */
  signal: AbortSignal;
  limits: Map<string, Waiting<number | undefined>>;
  bodies: Map<string, Waiting<string>>;
  end: (err: Error) => void;
}

export interface RemoteTriggersClientOptions {
  baseUrl?: string;
  token?: string;
  memory?: TriggerMessageMemory;
  pingIntervalMs?: number;
  connectTimeoutMs?: number;
}

/**
 * Thin WebSocket client that delegates vendor trigger functions (`SQS`, `Pub/Sub`,
 * `Kafka`) to the runner image's `triggers` mode while keeping scheduling, gating,
 * dedup/ingest, cursor persistence, and stream reconciliation inside `svc`.
 *
 * Uses its own secret (`TRIGGERS_INTERNAL_TOKEN`, never `SVC_INTERNAL_TOKEN` or
 * `PROBE_INTERNAL_TOKEN`), signs every upgrade request with v2 internal HMAC, and
 * refuses plain `ws://` / `http://` to non-loopback hosts.
 *
 * Delivery guarantee (`runner-contracts/triggerTypes`):
 * - `ack` is sent ONLY after `onMessage`, `onNotHandedOver`, or `onRefused` resolves.
 * - Any rejection sends `nack` with `stopBatch`/code/message preserved.
 * - If the socket breaks, the call rejects and nothing unanswered is acknowledged.
 */
@Injectable()
export class RemoteTriggersClientService {
  private readonly logger = new Logger(RemoteTriggersClientService.name);

  private readonly memory: TriggerMessageMemory;

  constructor(
    @Optional()
    @Inject(REMOTE_TRIGGERS_OPTIONS)
    private readonly opts: RemoteTriggersClientOptions = {},
  ) {
    this.memory = opts.memory ?? new TriggerMessageMemory();
  }

  private loadConfig(): { endpoint: string; token: string; pingIntervalMs: number; connectTimeoutMs: number } {
    const rawUrl = (this.opts.baseUrl ?? process.env[TRIGGERS_URL_ENV] ?? '').trim();
    const token = (this.opts.token ?? process.env[TRIGGERS_TOKEN_ENV] ?? '').trim();
    if (!rawUrl || !token) {
      throw new Error(`Remote triggers mode is not configured (missing ${TRIGGERS_URL_ENV} or ${TRIGGERS_TOKEN_ENV})`);
    }
    const endpoint = resolveWsEndpoint(rawUrl);
    if (!endpoint) {
      throw new Error(`Refusing to connect to ${TRIGGERS_URL_ENV} over plain ws:// or http:// to a non-loopback host`);
    }
    return {
      endpoint,
      token,
      pingIntervalMs: this.opts.pingIntervalMs ?? parsePositiveInt(process.env.TRIGGERS_PING_INTERVAL_MS, DEFAULT_PING_INTERVAL_MS),
      connectTimeoutMs: this.opts.connectTimeoutMs ?? parsePositiveInt(process.env.TRIGGERS_CONNECT_TIMEOUT_MS, DEFAULT_CONNECT_TIMEOUT_MS),
    };
  }

  private openSocket(cfg: { endpoint: string; token: string; pingIntervalMs: number; connectTimeoutMs: number }): Promise<{ ws: WebSocket; stopPing: () => void }> {
    return new Promise((resolveOpen, rejectOpen) => {
      let settled = false;
      const ws = new WebSocket(cfg.endpoint, {
        headers: signUpgradeHeaders(cfg.token),
        // A body comes only when it was asked for, and its cost is at least twice its size.
        maxPayload: Math.max(MIN_FRAME_BYTES, this.memory.maxCost),
        handshakeTimeout: cfg.connectTimeoutMs,
      });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        ws.terminate();
        rejectOpen(new Error('Timed out connecting to runner triggers service'));
      }, cfg.connectTimeoutMs);
      timer.unref?.();

      let alive = true;
      let pingTimer: NodeJS.Timeout | undefined;
      const stopPing = (): void => {
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = undefined;
        }
      };

      ws.once('open', () => {
        if (settled) {
          ws.terminate();
          return;
        }
        settled = true;
        clearTimeout(timer);
        pingTimer = setInterval(() => {
          if (!alive) {
            stopPing();
            ws.terminate();
            return;
          }
          alive = false;
          ws.ping();
        }, cfg.pingIntervalMs);
        pingTimer.unref?.();
        ws.on('pong', () => {
          alive = true;
        });
        resolveOpen({ ws, stopPing });
      });

      ws.once('unexpected-response', (req, res) => {
        req.destroy();
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stopPing();
        rejectOpen(new Error(`Runner triggers service rejected connection (HTTP ${res.statusCode ?? 0})`));
      });

      ws.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stopPing();
        rejectOpen(new Error(`Runner triggers service unreachable: ${err.message}`));
      });
    });
  }

  private hydrateMessage(wire: WirePollMessage, callId: string, ws: WebSocket, pendingLimits: Map<string, { resolve: (v: number | undefined) => void; reject: (e: Error) => void }>): PollMessage {
    const msg: PollMessage = {
      id: wire.id,
      body: undefined,
      ...(wire.metadata !== undefined ? { metadata: wire.metadata } : {}),
      ...(wire.deliveries !== undefined ? { deliveries: wire.deliveries } : {}),
    };
    if (wire.hasDeliveryLimit) {
      msg.deliveryLimit = () => {
        if (ws.readyState !== WebSocket.OPEN) {
          return Promise.reject(new Error('Trigger connection closed before reading delivery limit'));
        }
        const reqId = randomBytes(12).toString('hex');
        return new Promise<number | undefined>((resolveLim, rejectLim) => {
          pendingLimits.set(reqId, { resolve: resolveLim, reject: rejectLim });
          ws.send(JSON.stringify({ type: 'delivery_limit_req', reqId, callId }));
        });
      };
    }
    return msg;
  }

  /**
   * Hands one message over, with its body once there is memory for it. The answer goes out only when
   * `use` has ended, and nothing keeps the body after that.
   */
  private handOver(call: Call, callId: string, wire: WirePollMessage, use: (message: PollMessage) => Promise<void>): void {
    const { ws } = call;
    const message = this.hydrateMessage(wire, callId, ws, call.limits);
    const work = async (): Promise<void> => {
      if (!wire.body) return use(message);
      const release = await this.memory.reserve(call.organizationId, wire.body, call.signal);
      try {
        message.body = JSON.parse(wire.body.text ?? (await this.askForBody(call, callId))) as unknown;
        await use(message);
      } finally {
        release();
      }
    };
    void work().then(
      () => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ack', callId }));
      },
      (err: unknown) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'nack', callId, error: serializeError(err) }));
      },
    );
  }

  private askForBody({ ws, bodies }: Call, callId: string): Promise<string> {
    if (ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('Trigger connection closed before the body of a message came'));
    return new Promise((resolve, reject) => {
      bodies.set(callId, { resolve, reject });
      ws.send(JSON.stringify({ type: 'body_req', callId }));
    });
  }

  private takeBody({ bodies }: Call, data: Buffer | ArrayBuffer | Buffer[]): void {
    const frame = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
    const callId = frame.toString('latin1', 0, CALL_ID_BYTES);
    const waiter = bodies.get(callId);
    bodies.delete(callId);
    waiter?.resolve(frame.toString('utf8', CALL_ID_BYTES));
  }

  private newCall(ws: WebSocket, config: TriggerPollConfig, signal: AbortSignal): Call {
    const over = new AbortController();
    const call: Call = {
      ws,
      organizationId: typeof config.config['organizationId'] === 'string' ? config.config['organizationId'] : undefined,
      signal: AbortSignal.any([signal, over.signal]),
      limits: new Map(),
      bodies: new Map(),
      end: (err) => {
        over.abort();
        for (const waiter of [...call.limits.values(), ...call.bodies.values()]) waiter.reject(err);
        call.limits.clear();
        call.bodies.clear();
      },
    };
    return call;
  }

  createPollFunction(vendor: string, componentName: string): PollFunction {
    return async (config: TriggerPollConfig, creds: unknown, opts: PollOptions): Promise<PollResult> => {
      const cfg = this.loadConfig();
      const { ws, stopPing } = await this.openSocket(cfg);
      if (opts.signal.aborted) {
        stopPing();
        ws.close(1000, 'aborted');
        throw new Error('Aborted while connecting to runner triggers service');
      }
      const call = this.newCall(ws, config, opts.signal);
      const pendingLimits = call.limits;

      let giveUp: NodeJS.Timeout | undefined;
      // Forward abort WITHOUT closing the socket so already-ingested messages can still be acked.
      const onAbort = (): void => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'abort' }));
        }
        giveUp = setTimeout(() => ws.terminate(), GIVE_UP_AFTER_MS);
        giveUp.unref();
      };
      opts.signal.addEventListener('abort', onAbort, { once: true });

      return new Promise<PollResult>((resolvePoll, rejectPoll) => {
        let finished = false;
        const finishOk = (result: PollResult): void => {
          if (finished) return;
          finished = true;
          clearTimeout(giveUp);
          stopPing();
          opts.signal.removeEventListener('abort', onAbort);
          call.end(new Error('Poll completed'));
          if (ws.readyState === WebSocket.OPEN) ws.close(1000, 'done');
          resolvePoll(result);
        };
        const finishErr = (err: Error): void => {
          if (finished) return;
          finished = true;
          clearTimeout(giveUp);
          stopPing();
          opts.signal.removeEventListener('abort', onAbort);
          call.end(err);
          if (ws.readyState === WebSocket.OPEN) ws.close(1000, 'error');
          rejectPoll(err);
        };

        ws.on('message', (data, isBinary) => {
          if (finished) return;
          if (isBinary) {
            this.takeBody(call, data);
            return;
          }
          let frame: ServerFrame;
          try {
            frame = JSON.parse(rawDataToString(data)) as ServerFrame;
          } catch {
            finishErr(new Error('Runner triggers service sent invalid JSON'));
            return;
          }

          if (frame.type === 'on_message') {
            this.handOver(call, frame.callId, frame.message, (message) => opts.onMessage(message));
            return;
          }
          if (frame.type === 'on_not_handed_over') {
            this.handOver(call, frame.callId, frame.message, (message) => opts.onNotHandedOver(message, frame.reason));
            return;
          }
          if (frame.type === 'delivery_limit_res') {
            const entry = pendingLimits.get(frame.reqId);
            if (!entry) return;
            pendingLimits.delete(frame.reqId);
            if (frame.error) entry.reject(deserializeError(frame.error));
            else entry.resolve(decodeDeliveryLimit(frame.value));
            return;
          }
          if (frame.type === 'poll_result') {
            finishOk({
              messages: frame.messages,
              ...(frame.nextCursor !== undefined ? { nextCursor: frame.nextCursor } : {}),
            });
            return;
          }
          if (frame.type === 'poll_error' && frame.error.code === 'BUSY') {
            // Nothing is wrong with this trigger. Its next poll comes at its time.
            this.logger.warn('The runner triggers service has no place for this poll now; it needs more memory or another process', { vendor, componentName });
            finishOk({ messages: [] });
            return;
          }
          if (frame.type === 'poll_error') {
            finishErr(deserializeError(frame.error));
          }
        });

        ws.on('close', () => {
          finishErr(new Error(`Runner triggers connection closed before poll finished (${vendor}.${componentName})`));
        });

        ws.on('error', (err) => {
          this.logger.warn('Triggers WebSocket error during poll', { vendor, componentName, err: err.message });
          finishErr(new Error(`Runner triggers connection error (${vendor}.${componentName}): ${err.message}`));
        });

        ws.send(
          JSON.stringify({
            type: 'start_poll',
            trigger: { ...config, vendor, componentName },
            creds,
            ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
            receiveForMs: opts.receiveForMs,
            ...(opts.oneAtATime !== undefined ? { oneAtATime: opts.oneAtATime } : {}),
            ...(opts.maxWaitSeconds !== undefined ? { maxWaitSeconds: opts.maxWaitSeconds } : {}),
          }),
        );
      });
    };
  }

  createStreamFunction(vendor: string, componentName: string): StreamFunction {
    return async (config: TriggerPollConfig, creds: unknown, opts: StreamOptions): Promise<StreamSession> => {
      const cfg = this.loadConfig();
      const { ws, stopPing } = await this.openSocket(cfg);
      if (opts.signal.aborted) {
        stopPing();
        ws.close(1000, 'aborted');
        throw new Error('Aborted while connecting to runner triggers service');
      }
      const call = this.newCall(ws, config, opts.signal);
      const pendingLimits = call.limits;

      let started = false;
      let stoppedByClient = false;
      let doneSettled = false;
      let resolveDone!: () => void;
      let rejectDone!: (err: Error) => void;
      const done = new Promise<void>((res, rej) => {
        resolveDone = res;
        rejectDone = rej;
      });

      const finishDone = (err?: Error): void => {
        if (doneSettled) return;
        doneSettled = true;
        stopPing();
        opts.signal.removeEventListener('abort', onAbort);
        call.end(err ?? new Error('Stream stopped'));
        if (err) rejectDone(err);
        else resolveDone();
      };

      let stopPromise: Promise<void> | null = null;
      const stop = (): Promise<void> => {
        if (stopPromise) return stopPromise;
        stoppedByClient = true;
        stopPromise = new Promise<void>((resolveStop) => {
          if (ws.readyState === WebSocket.CLOSED) {
            finishDone();
            resolveStop();
            return;
          }
          const t = setTimeout(() => {
            ws.terminate();
            finishDone();
            resolveStop();
          }, 15_000);
          t.unref?.();
          ws.once('close', () => {
            clearTimeout(t);
            finishDone();
            resolveStop();
          });
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'stop_stream' }));
          }
        });
        return stopPromise;
      };

      const onAbort = (): void => {
        void stop();
      };
      opts.signal.addEventListener('abort', onAbort, { once: true });

      return new Promise<StreamSession>((resolveStart, rejectStart) => {
        ws.on('message', (data, isBinary) => {
          if (isBinary) {
            this.takeBody(call, data);
            return;
          }
          let frame: ServerFrame;
          try {
            frame = JSON.parse(rawDataToString(data)) as ServerFrame;
          } catch {
            const err = new Error('Runner triggers service sent invalid JSON');
            if (!started) rejectStart(err);
            finishDone(err);
            ws.close(1007, 'invalid JSON');
            return;
          }

          if (frame.type === 'stream_started') {
            if (!started) {
              started = true;
              resolveStart({ stop, done });
            }
            return;
          }
          if (frame.type === 'stream_start_error') {
            const err = deserializeError(frame.error);
            if (!started) rejectStart(err);
            finishDone(err);
            if (ws.readyState === WebSocket.OPEN) ws.close(1000, 'start error');
            return;
          }
          if (frame.type === 'on_message') {
            this.handOver(call, frame.callId, frame.message, (message) => opts.onMessage(message));
            return;
          }
          if (frame.type === 'on_refused') {
            if (!opts.onRefused) {
              this.handOver(call, frame.callId, frame.message, () => Promise.reject(new Error('No onRefused callback provided')));
              return;
            }
            const onRefused = opts.onRefused;
            this.handOver(call, frame.callId, frame.message, (message) => onRefused(message, frame.reason));
            return;
          }
          if (frame.type === 'delivery_limit_res') {
            const entry = pendingLimits.get(frame.reqId);
            if (!entry) return;
            pendingLimits.delete(frame.reqId);
            if (frame.error) entry.reject(deserializeError(frame.error));
            else entry.resolve(decodeDeliveryLimit(frame.value));
            return;
          }
          if (frame.type === 'stream_stopped') {
            if (!started) {
              rejectStart(new Error('Stream stopped before starting'));
            }
            finishDone();
            if (ws.readyState === WebSocket.OPEN) ws.close(1000, 'stopped');
            return;
          }
          if (frame.type === 'stream_crashed') {
            const err = deserializeError(frame.error);
            if (!started) rejectStart(err);
            finishDone(err);
            if (ws.readyState === WebSocket.OPEN) ws.close(1000, 'crashed');
          }
        });

        ws.on('close', () => {
          const err = new Error(`Runner triggers connection closed unexpectedly (${vendor}.${componentName})`);
          if (!started) rejectStart(err);
          finishDone(stoppedByClient ? undefined : err);
        });

        ws.on('error', (err) => {
          this.logger.warn('Triggers WebSocket error during stream', { vendor, componentName, err: err.message });
          const wrapped = new Error(`Runner triggers connection error (${vendor}.${componentName}): ${err.message}`);
          if (!started) rejectStart(wrapped);
          finishDone(stoppedByClient ? undefined : wrapped);
        });

        ws.send(
          JSON.stringify({
            type: 'start_stream',
            trigger: { ...config, vendor, componentName },
            creds,
            hasOnRefused: opts.onRefused !== undefined,
          }),
        );
      });
    };
  }
}
