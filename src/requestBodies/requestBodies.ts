import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { HttpException, HttpStatus, Logger, PayloadTooLargeException, RequestTimeoutException, ServiceUnavailableException, UnsupportedMediaTypeException } from '@nestjs/common';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { KFMetrics } from '../shared/metrics/kfMetrics.js';
import { KeyedLimiter } from '../shared/keyedLimiter.js';
import { JsonStructureCounter } from '../shared/jsonStructure.js';
import { LocalThrottleCounters } from '../shared/localThrottleCounters.js';
import { bucketKeyForIp } from '../triggers/guards/webhook-rate-limit.guard.js';
import { BytePool, NoRoomError, type ByteRoom } from '../shared/bytePool.js';
import { bodyRouteOf, normalizePath, OUTSIDER_BODY_LIMIT, type BodyRoute } from './bodyRoutes.js';
import type { Caller } from './callers.js';
import { Pieces } from './pieces.js';

const MB = 1024 * 1024;
export const DEFAULT_BODY_BUDGET_MB = 64;
/** Below this, webhooks of the largest size would hold each other up. */
export const MIN_BODY_BUDGET_MB = 16;

/** A body has this long to arrive, and somebody known a second more for each of these bytes: a slow line needs it. */
export const BODY_ARRIVES_WITHIN_MS = 10_000;
const SLOWEST_BYTES_PER_SECOND = 16 * 1024;
const moreTimeFor = (bytes: number, caller: Caller | null): number => (caller ? (bytes / SLOWEST_BYTES_PER_SECOND) * 1000 : 0);
/** Counted from the end of that. Then the room is given back even if the answer still goes on. */
const BODY_IS_USED_WITHIN_MS = 30_000;
/** While another body of the same address waits for its turn, one has only this long. */
const OUTSIDER_IS_SLOW_AFTER_MS = 2_000;

/** Requests with a body from one address without a valid token in a minute, webhooks aside. The routes have limits of their own below it. */
export const OUTSIDER_BODIES_PER_MIN = 600;
const MINUTE_MS = 60_000;

const WARN_EVERY_MS = 60_000;

export interface RequestBodyOptions {
  /** For all bodies together. Outsiders have half of it, half of that for webhooks; users a quarter; runners and agents a quarter. */
  budgetMb?: number;
  /** Without it everybody is an outsider. */
  callerOf?: (req: Request, normalizedPath: string) => Promise<Caller | null>;
  /** Counts a webhook by its address, and throws when there were too many. */
  countWebhook?: (req: Request) => Promise<void>;
  /** Without the time that a known sender gets on top for a large body. */
  arrivesWithinMs?: number;
  /** Counted from the end of that. */
  usedWithinMs?: number;
}

type WithRawBody = { rawBody?: Buffer };

class SenderLeft extends Error {}

const noRoom = (): ServiceUnavailableException => new ServiceUnavailableException({ code: 'TOO_MANY_BODIES', message: 'The server receives too much data at the moment. Try again shortly.', retryAfterSeconds: 5 });

const tooLarge = (limit: number): PayloadTooLargeException => new PayloadTooLargeException(`Request body is too large. The limit is ${Math.floor(limit / 1024)} KB.`);

const hasBody = (req: Request): boolean => req.headers['transfer-encoding'] !== undefined || req.headers['content-length'] !== undefined;

const isCompressed = (req: Request): boolean => (req.headers['content-encoding'] ?? 'identity').toLowerCase() !== 'identity';

/** The size that a body says to have, or Infinity if it does not say. */
const declaredBytes = (req: Request): number => (req.headers['transfer-encoding'] === undefined ? Number(req.headers['content-length']) : Infinity);

/** The bytes as they come, as long as there is room. Stops at `limit`, and when `stop` says so. The listeners go away with the promise, so what comes later is dropped. */
function collect(req: IncomingMessage, room: ByteRoom, limit: number, withinMs: number, stop: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const pieces = new Pieces();
    const onData = (chunk: Buffer): void => {
      if (pieces.bytes + chunk.length > limit) return fail(tooLarge(limit));
      pieces.add(chunk);
      const roomThere = room.grow(chunk.length);
      if (!roomThere) return;
      req.pause();
      roomThere.then(() => req.resume(), fail);
    };
    const onEnd = (): void => {
      settle();
      resolve(pieces.whole());
    };
    const onClose = (): void => fail(new SenderLeft());
    const onStop = (): void => fail(stop.reason as Error);
    const timer = setTimeout(() => fail(new RequestTimeoutException('The body of the request took too long to arrive.')), withinMs);
    const settle = (): void => {
      clearTimeout(timer);
      req.off('data', onData).off('end', onEnd).off('close', onClose).off('error', onClose);
      stop.removeEventListener('abort', onStop);
    };
    const fail = (err: Error): void => {
      settle();
      pieces.drop();
      reject(err);
    };
    req.on('data', onData).on('end', onEnd).on('close', onClose).on('error', onClose);
    stop.addEventListener('abort', onStop, { once: true });
  });
}

/** Runs a parser of Express over bytes that were read already, so that charsets, encodings and errors are its own. */
function parse(parser: RequestHandler, req: Request, bytes: Buffer): Promise<{ body: unknown; rawBody?: Buffer }> {
  const read = Object.assign(Readable.from([bytes], { objectMode: false }), { headers: { ...req.headers, 'transfer-encoding': undefined, 'content-length': String(bytes.length) } }) as unknown as Request & WithRawBody;
  return new Promise((resolve, reject) => {
    void parser(read, undefined as unknown as Response, (err?: unknown) => (err ? reject(err instanceof Error ? err : new Error('the body could not be parsed')) : resolve({ body: read.body, rawBody: read.rawBody })));
  });
}

type Format = 'json' | 'form';

/** What the route takes of it, or null: then nobody reads the body. */
function formatOf(req: Request, route: BodyRoute): Format | null {
  if (req.is('application/json')) return 'json';
  return route.form && req.is('application/x-www-form-urlencoded') ? 'form' : null;
}

/** An outsider's JSON has at most one value for so many bytes of the limit. The bills of token-svc have one for 13. */
const BYTES_PER_VALUE = 10;
/** Objects and lists in the JSON of a user. A flow of 1 MB has some 10,000. Runners and agents send data of any shape. */
const MAX_CONTAINERS_OF_USER = 50_000;
class TooManyValues extends Error {}

/** As UTF-8, in which the values are counted. JSON has no other charset (RFC 8259, 8.1); of the older ones UTF-16 is still taken. */
function inUtf8(bytes: Buffer, charset: string): Uint8Array {
  if (charset === 'utf-8') return bytes;
  if (charset === 'utf-16le' || charset === 'utf-16be') return new TextEncoder().encode(new TextDecoder(charset).decode(bytes));
  throw new UnsupportedMediaTypeException(`JSON must be sent in UTF-8, and not in ${charset.toUpperCase()}.`);
}

function parserOf(route: BodyRoute, format: Format, limit: number, caller: Caller | null): RequestHandler {
  const type = format === 'json' ? 'application/json' : 'application/x-www-form-urlencoded';
  const isParsed = format === 'json' && route.json === 'parsed';
  // Called with what is parsed next, uncompressed.
  const verify = (req: IncomingMessage & WithRawBody, _res: unknown, bytes: Buffer, charset: string): void => {
    if (route.keepsBytes) req.rawBody = bytes;
    if (!isParsed || caller?.kind === 'machine') return;
    const values = new JsonStructureCounter();
    values.add(inUtf8(bytes, charset));
    if (caller ? values.containers > MAX_CONTAINERS_OF_USER : values.outside > limit / BYTES_PER_VALUE) throw new TooManyValues();
  };
  const options = { type, limit, verify };
  if ((format === 'json' ? route.json : route.form) === 'bytes') return express.raw(options);
  return format === 'json' ? express.json(options) : express.urlencoded({ ...options, extended: false });
}

/**
 * Reads the bodies of all requests, before any guard. (svc is the only one to do so, Nest's own parsers are off.)
 *
 * What is not known about the sender here decides how much it may send: see bodyRoutes.ts for the sizes, callers.ts for
 * who is known. The bodies in memory have a limit together, divided by the kind of sender, so that a flood from outside takes nothing
 * from the people who are signed in, nor from runners and agents.
 *
 * A body that is not read stays on the network until dropRest() takes it.
 */
export function requestBodies({ budgetMb = DEFAULT_BODY_BUDGET_MB, callerOf, countWebhook, arrivesWithinMs = BODY_ARRIVES_WITHIN_MS, usedWithinMs = BODY_IS_USED_WITHIN_MS }: RequestBodyOptions = {}): RequestHandler {
  const logger = new Logger('RequestBodies');
  const webhooks = new BytePool({ bytes: (budgetMb / 4) * MB, bytesPerHolder: (budgetMb / 8) * MB, slowAfterMs: OUTSIDER_IS_SLOW_AFTER_MS });
  // Those that are parsed before their signature is checked: parsed, they take many times their size.
  const parsedWebhooks = new BytePool({ bytes: (budgetMb / 8) * MB, bytesPerHolder: (budgetMb / 32) * MB, slowAfterMs: OUTSIDER_IS_SLOW_AFTER_MS });
  // Logins and the like are small, and must not wait behind webhooks.
  const outsiders = new BytePool({ bytes: (budgetMb / 8) * MB, bytesPerHolder: (budgetMb / 32) * MB, slowAfterMs: OUTSIDER_IS_SLOW_AFTER_MS });
  const users = new BytePool({ bytes: (budgetMb / 4) * MB, bytesPerHolder: (budgetMb / 16) * MB });
  const agents = new BytePool({ bytes: (budgetMb / 8) * MB, bytesPerHolder: (budgetMb / 16) * MB });
  const workers = new BytePool({ bytes: (budgetMb / 8) * MB });
  const poolOf = (caller: Caller | null, route: BodyRoute): BytePool => {
    if (!caller && route.json === 'bytes') return webhooks;
    if (!caller) return route.limit > OUTSIDER_BODY_LIMIT ? parsedWebhooks : outsiders;
    if (caller.kind === 'user') return users;
    return caller.isUnlimited ? workers : agents;
  };
  const outsiderCounts = new LocalThrottleCounters();
  let warnedAt = 0;
  let sinceWarning = 0;

  const noteRefusal = (reason: 'too_large' | 'too_slow' | 'no_room' | 'too_many'): void => {
    KFMetrics.requestBodiesRefused.add(1, { reason });
    if (reason === 'too_large' || reason === 'too_many') return;
    sinceWarning++;
    if (Date.now() - warnedAt < WARN_EVERY_MS) return;
    logger.warn(`${sinceWarning} request bodies refused since the last such line, the latest because ${reason === 'no_room' ? 'there was no room for it (HTTP_BODY_BUDGET_MB)' : 'it arrived too slowly'}`);
    warnedAt = Date.now();
    sinceWarning = 0;
  };

  const countOutsider = (address: string): void => {
    const { isBlocked, timeToBlockExpire } = outsiderCounts.hit(address, MINUTE_MS, OUTSIDER_BODIES_PER_MIN, 0);
    if (!isBlocked) return;
    noteRefusal('too_many');
    throw new HttpException({ message: 'Too many requests. Try again later.', retryAfterSeconds: timeToBlockExpire }, HttpStatus.TOO_MANY_REQUESTS);
  };

  /** Settles when the handler may go on. */
  const read = async (req: Request & WithRawBody, res: Response): Promise<void> => {
    const path = normalizePath(req.path);
    const route = bodyRouteOf(path);
    const format = formatOf(req, route);
    if (!format) return dropRest(req, res, bucketKeyForIp(req.ip ?? 'unknown'));

    const left = new AbortController();
    res.once('close', () => left.abort());
    const address = bucketKeyForIp(req.ip ?? 'unknown');
    const caller = route.limitForKnown === undefined || !callerOf ? null : await callerOf(req, path);
    if (route.countsAsWebhook) await countWebhook?.(req);
    else if (!caller) countOutsider(address);

    const limit = caller ? route.limitForKnown! : route.limit;
    const declared = declaredBytes(req);
    if (declared > limit && declared !== Infinity) {
      // With a token that is not valid any more: the guard says so, and the client gets a new one and repeats.
      if (!caller && req.headers.authorization !== undefined && declared <= (route.limitForKnown ?? 0)) return dropRest(req, res, address);
      noteRefusal('too_large');
      throw tooLarge(limit);
    }

    const takenAway = new AbortController();
    const size = isCompressed(req) ? limit : Math.min(declared, limit);
    const withinMs = arrivesWithinMs + moreTimeFor(size, caller);
    let room: ByteRoom;
    try {
      room = await poolOf(caller, route).take(caller?.id ?? address, size, () => takenAway.abort(new NoRoomError()), left.signal);
    } catch (err) {
      if (left.signal.aborted) throw new SenderLeft();
      noteRefusal('no_room');
      throw err instanceof NoRoomError ? noRoom() : err;
    }
    if (left.signal.aborted) {
      room.release();
      throw new SenderLeft();
    }
    // The handler keeps the body until it has answered. An answer that is streamed for minutes no longer needs it.
    const longEnough = setTimeout(() => room.release(), usedWithinMs + withinMs).unref();
    res.once('close', () => {
      clearTimeout(longEnough);
      room.release();
    });
    try {
      const bytes = await collect(req, room, limit, withinMs, takenAway.signal);
      // What comes out of it is known only afterwards.
      if (isCompressed(req)) await room.grow(limit - bytes.length);
      const parsed = await parse(parserOf(route, format, limit, caller), req, bytes);
      room.arrived(Math.max(bytes.length, parsed.rawBody?.length ?? 0));
      req.body = parsed.body;
      if (parsed.rawBody) req.rawBody = parsed.rawBody;
    } catch (err) {
      room.release();
      if (err instanceof TooManyValues) {
        noteRefusal('too_large');
        throw new PayloadTooLargeException('Request body has too many values.');
      }
      if (err instanceof PayloadTooLargeException) noteRefusal('too_large');
      if (err instanceof RequestTimeoutException) noteRefusal('too_slow');
      if (!(err instanceof NoRoomError)) throw err;
      if (left.signal.aborted) throw new SenderLeft();
      noteRefusal('no_room');
      throw noRoom();
    }
  };

  return (req: Request, res: Response, next: NextFunction): void => {
    if (!hasBody(req)) return next();
    read(req, res).then(
      () => next(),
      (err: unknown) => {
        // Nobody is there to read an answer.
        if (err instanceof SenderLeft) return;
        void dropRest(req, res, bucketKeyForIp(req.ip ?? 'unknown')).then(() => next(err));
      },
    );
  };
}

const REST_ENDS_WITHIN_MS = 5_000;
const dropping = new KeyedLimiter(32, 8);
/** More do not wait for that, for each has some 200 KB in the buffers of its connection. They may lose the answer. */
const MAX_WAITING_TO_DROP = 128;
const MAX_WAITING_TO_DROP_PER_ADDRESS = 32;
const waitingToDrop = new Map<string, number>();
let allWaitingToDrop = 0;

/**
 * Many senders read the answer only when all of the body is sent. So the rest is taken and dropped, for a while.
 * A few at a time: what a thousand connections send at once would keep the process busy for seconds, and everybody waits.
 *
 * Settles when the answer may be sent. Node closes a connection that is not kept right after it, and the sender
 * would lose the answer if it still sends then.
 */
async function dropRest(req: Request, res: Response, address: string): Promise<void> {
  const { socket } = req;
  if (req.complete || socket.destroyed || declaredBytes(req) === 0) return;
  const isSmall = declaredBytes(req) <= OUTSIDER_BODY_LIMIT;
  // Node itself would take all that comes after the answer.
  const close = (): void => {
    if (req.complete) return;
    if (res.writableFinished) socket.destroySoon();
    else res.once('finish', () => socket.destroySoon());
  };
  const ofAddress = waitingToDrop.get(address) ?? 0;
  if (!isSmall && (allWaitingToDrop >= MAX_WAITING_TO_DROP || ofAddress >= MAX_WAITING_TO_DROP_PER_ADDRESS)) return close();

  let isOver = false;
  const end = new Promise<void>((resolve) => {
    const over = (): void => {
      isOver = true;
      socket.off('close', over);
      resolve();
    };
    req.once('end', over);
    // The request itself does not say so any more once it is answered.
    socket.once('close', over);
    setTimeout(over, REST_ENDS_WITHIN_MS).unref();
  });
  const itsTurn = new Promise<void>((resolve) => {
    if (isSmall) return resolve(void req.resume());
    allWaitingToDrop++;
    waitingToDrop.set(address, ofAddress + 1);
    void dropping
      .run(address, async () => {
        resolve();
        if (isOver) return;
        req.resume();
        await end;
      })
      .finally(() => {
        allWaitingToDrop--;
        const left = waitingToDrop.get(address)! - 1;
        if (left > 0) waitingToDrop.set(address, left);
        else waitingToDrop.delete(address);
      });
  });
  await Promise.race([itsTurn, end]);
  if (!isOver && res.shouldKeepAlive) return void end.then(close);
  await end;
  close();
}
