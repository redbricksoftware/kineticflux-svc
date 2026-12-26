/**
 * EvalSvcProxyController — wildcard pass-through proxy for eval-svc.
 *
 * Every request to /admin/eval-svc/* is:
 *   1. Authenticated (AccessTokenGuard validates the JWT cookie / bearer).
 *   2. Authorization-checked (PermissionsRESTGuard requires PLATFORM_ADMIN).
 *   3. Forwarded to eval-svc:3002 with the prefix stripped.
 *   4. The user's JWT cookie is forwarded for user-identity context (eval-svc
 *      uses it to populate runs.triggeredByUserId per spec §5.2); eval-svc
 *      additionally requires `Authorization: Bearer ${EVAL_INTERNAL_TOKEN}` for
 *      cross-svc auth, which replaces any inbound Authorization header.
 *
 * SSE pass-through: when the client requests /admin/eval-svc/runs/:id/events,
 * the downstream response is `text/event-stream`. We detect this via the
 * request URL and switch to stream-pipe mode, preserving the SSE headers.
 *
 * SSE limits (M2):
 *   - EVAL_SVC_SSE_MAX_CONNECTIONS (default 50): 429 when exceeded.
 *   - EVAL_SVC_SSE_MAX_DURATION_MS (default 1800000 / 30 min, like eval-svc):
 *     forced close to clean orphaned connections.
 */
import { All, BadRequestException, Controller, ForbiddenException, Inject, Logger, MethodNotAllowedException, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOperation, ApiResponse, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { posix } from 'node:path';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../auth/decorators/permissions.decorator.js';
import { EvalSvcProxyService } from './eval-svc-proxy.service.js';
import { evalSvcConfig } from './eval-svc.config.js';
import { EVAL_SVC_REDIS_CLIENT, EVAL_SVC_SSE_ACTIVE_KEY, EVAL_SVC_SSE_ACTIVE_TTL_S } from './eval-svc.constants.js';

/**
 * RES-SVC-14: SSE comment-line heartbeat interval. Comfortably under the 60s
 * idle timeout typical of load balancers and reverse proxies, and well under
 * the 90s EventSource clients tend to tolerate.
 */
const SSE_HEARTBEAT_MS = 25_000;

/**
 * Minimal Redis surface the SSE counter needs (ASMISC-6). Keeps the controller
 * decoupled from the full ioredis type and trivially mockable in unit tests.
 */
export interface SseCounterRedis {
  incr(key: string): Promise<number>;
  decr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
}

/** Routes that should be proxied as SSE streams (keep-alive, no body buffering). */
const SSE_PATH_PATTERN = /\/runs\/[^/]+\/events$/;

@ApiTags('Eval-svc — Admin Proxy')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT.' })
@ApiForbiddenResponse({ description: 'Authenticated user lacks PLATFORM_ADMIN.' })
@Controller('admin/eval-svc')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
export class EvalSvcProxyController {
  private readonly logger = new Logger(EvalSvcProxyController.name);
  private readonly sseMaxConnections: number;
  private readonly sseMaxDurationMs: number;

  constructor(
    private readonly proxy: EvalSvcProxyService,
    // ASMISC-6: distributed SSE connection counter lives in Redis (global key,
    // INCR/DECR) so the cap is enforced fleet-wide, not per-replica, and a pod
    // crash self-heals via the key TTL instead of leaking a phantom slot.
    @Inject(EVAL_SVC_REDIS_CLIENT) private readonly redis: SseCounterRedis,
  ) {
    const cfg = evalSvcConfig();
    this.sseMaxConnections = cfg.sseMaxConnections;
    this.sseMaxDurationMs = cfg.sseMaxDurationMs;
  }

  @ApiOperation({ summary: 'Pass-through proxy to eval-svc (PLATFORM_ADMIN only)' })
  @ApiResponse({ status: 200, description: 'Response from eval-svc (shape varies by route).' })
  @ApiResponse({ status: 202, description: 'Accepted (e.g. POST /test-cases/:id/run).' })
  @ApiResponse({ status: 204, description: 'No content (DELETE).' })
  @ApiResponse({ status: 429, description: 'SSE connection cap exceeded.' })
  @All('*path')
  async proxyAll(@Req() req: Request, @Res() res: Response): Promise<void> {
    // Strip the /admin/eval-svc prefix to get the downstream path.
    // req.path on a catch-all includes the leading slash.
    const stripped = req.path.replace(/^\/admin\/eval-svc/, '') || '/';

    // G4 / W3 (PATTERN-QUERYVALIDATE): Block /internal/* before any downstream call.
    //
    // Two bypass vectors we must close:
    //   (a) Encoded characters in path segments: /admin/eval-svc/%69nternal
    //       → stripped = /%69nternal → decoded = /internal → blocked.
    //   (b) Encoded slashes: /admin/eval-svc/%2Finternal
    //       → stripped = /%2Finternal → decoded = //internal
    //       Without normalisation this bypasses the `/internal` prefix check.
    //       posix.normalize collapses repeated slashes and resolves dot-segments,
    //       so `//internal` → `/internal` and `/../internal` → `/internal`.
    //
    // Malformed percent-encoding (e.g. /%ZZ) would throw URIError from
    // decodeURIComponent — catch it and reject with 400 before reaching the guard.
    let decoded = stripped;
    try {
      for (let round = 0; round < 5; round++) {
        const next = decodeURIComponent(decoded);
        if (next === decoded) break;
        decoded = next;
      }
      if (decodeURIComponent(decoded) !== decoded) {
        throw new BadRequestException('excessive path encoding');
      }
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      throw new BadRequestException('malformed path encoding');
    }

    if (/[\\?#]/.test(decoded)) {
      throw new BadRequestException('invalid characters in path');
    }
    for (let i = 0; i < decoded.length; i += 1) {
      const code = decoded.charCodeAt(i);
      if (code <= 0x1f || code === 0x7f) {
        throw new BadRequestException('invalid characters in path');
      }
    }

    const rawNormalized = posix.normalize(decoded.startsWith('/') ? decoded : `/${decoded}`).replace(/\/{2,}/g, '/');
    const normalizedPath = rawNormalized.startsWith('/') ? rawNormalized : `/${rawNormalized}`;

    const lowerPath = normalizedPath.toLowerCase();
    if (lowerPath === '/internal' || lowerPath.startsWith('/internal/')) {
      throw new ForbiddenException('internal paths are not proxied');
    }

    // Build query-string params to forward.
    // svc-18-F9: normalize req.query to Record<string, string | string[]> — Express
    // yields string[] for repeated keys and nested objects for bracket syntax, so an
    // `as Record<string,string>` cast silently lies about the type.  Downstream axios
    // serialises arrays correctly when the param is typed honestly.
    const params = req.query as Record<string, string | string[]>;

    const isSSE = SSE_PATH_PATTERN.test(normalizedPath);

    if (isSSE) {
      const method = req.method.toUpperCase();
      if (method !== 'GET' && method !== 'POST') {
        throw new MethodNotAllowedException('SSE endpoint only supports GET and POST');
      }
      await this.handleSse(req, res, normalizedPath, params);
    } else {
      await this.handleJson(req, res, normalizedPath, params);
    }
  }

  // ─── JSON/standard pass-through ─────────────────────────────────────

  private async handleJson(req: Request, res: Response, path: string, params: Record<string, string | string[]>): Promise<void> {
    const method = req.method.toUpperCase() as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    const body: unknown = ['POST', 'PUT', 'PATCH'].includes(method) ? req.body : undefined;

    // L2: Audit log for mutating requests — forensic trail if eval-svc logs are lost.
    if (method !== 'GET') {
      const userId = (req as Request & { user?: { sub?: string } }).user?.sub;
      this.logger.log('eval-svc proxy', { method, path, userId });
    }

    // ASMISC-18: forward the validated user identity as a targeted header
    // (X-Kf-User-Id) instead of the entire browser Cookie jar — so no svc-set
    // cookie (now or future) leaks downstream to eval-svc.
    const userId = (req as Request & { user?: { sub?: string } }).user?.sub;
    const upstream = await this.proxy.forward({ method, path, params, body, userId });

    // Forward upstream response headers that are safe to re-expose.
    const safeHeaders = ['content-type', 'location', 'x-request-id'];
    for (const h of safeHeaders) {
      const val = upstream.headers[h];
      if (val) res.setHeader(h, val);
    }

    if (upstream.status === 204 || upstream.data === undefined || upstream.data === null || upstream.data === '') {
      res.status(upstream.status).end();
      return;
    }

    res.status(upstream.status).json(upstream.data);
  }

  // ─── SSE stream pass-through ─────────────────────────────────────────

  private async handleSse(req: Request, res: Response, path: string, params: Record<string, string | string[]>): Promise<void> {
    this.logger.debug(`[SSE] proxy handler start path=${path}`);

    // From the start, not once the stream runs: the client may leave during any wait below, and
    // its slot and the upstream connection would stay open until the time limit (svc-933-06).
    const left = new AbortController();
    res.on('close', () => left.abort());
    if (res.destroyed) return;

    // M2 + ASMISC-6: distributed connection cap. INCR first to atomically claim
    // a slot fleet-wide (avoids the per-replica check-then-increment race), then
    // 429 + DECR if we blew past the cap. Refresh the key TTL on every claim so
    // an actively-streaming fleet keeps the watchdog alive while a crashed pod's
    // phantom slot still expires. Fail-OPEN on a Redis error: never block a
    // PLATFORM_ADMIN's stream because the counter backend hiccuped.
    // svc-18-F4: track whether we actually claimed a slot via a successful INCR.
    // The fail-open path never increments, so cleanup must not decrement either —
    // an unclaimed DECR drives the counter negative and weakens the cap.
    let active: number;
    let slotClaimed = false;
    try {
      active = await this.redis.incr(EVAL_SVC_SSE_ACTIVE_KEY);
      slotClaimed = true;
      await this.redis.expire(EVAL_SVC_SSE_ACTIVE_KEY, EVAL_SVC_SSE_ACTIVE_TTL_S);
    } catch (err) {
      this.logger.warn('eval-svc SSE counter INCR failed — allowing (fail-open)', { message: err instanceof Error ? err.message : String(err) });
      active = 0; // treat as "within cap" so the fail-open stream proceeds
    }

    if (active > this.sseMaxConnections) {
      this.logger.warn('eval-svc SSE connection cap exceeded', { sseActiveConnections: active, sseMaxConnections: this.sseMaxConnections });
      // Release the slot we just claimed — this request is rejected.
      try {
        await this.redis.decr(EVAL_SVC_SSE_ACTIVE_KEY);
      } catch {
        // TTL reaps it; do not surface a counter error to the client.
      }
      res.status(429).json({ message: 'SSE connection limit exceeded. Try again later.' });
      return;
    }

    if (left.signal.aborted) {
      if (slotClaimed) await this.releaseSlot();
      return;
    }

    // HIGH 1 fix (A+B): the slot is claimed above (via INCR), right before the
    // try, so the catch path can always release it directly (cleanup is not
    // registered yet at that point). The `cleaned` flag inside `cleanup` makes
    // the three event listeners (res.close / stream.error / stream.end)
    // idempotent — only the first one that fires releases the slot; subsequent
    // fires are no-ops.

    const method = req.method.toUpperCase() as 'GET' | 'POST';

    // ASMISC-18: forward identity via X-Kf-User-Id, not the raw Cookie header.
    const userId = (req as Request & { user?: { sub?: string } }).user?.sub;

    // RES-SVC-14: headers are flushed AFTER the connect resolves, not before.
    // Flushing `200 text/event-stream` first meant a connect failure threw
    // BadGatewayException onto an already-committed response — the global filter
    // then hit ERR_HTTP_HEADERS_SENT trying to write a 502, the browser saw an
    // empty 200 stream, and EventSource treated the close as transient and
    // hammered a dead service. Nothing between here and the connect writes to
    // `res`, so deferring the flush costs nothing and turns that into a real 502.
    let upstream: Awaited<ReturnType<EvalSvcProxyService['forwardStream']>>;
    try {
      upstream = await this.proxy.forwardStream({ method, path, params, userId, signal: left.signal });
    } catch (err) {
      // forwardStream threw (e.g. ECONNREFUSED, or the connect-phase timeout)
      // after we may have claimed a slot. Release it now only if INCR
      // succeeded — cleanup is not registered yet.
      if (slotClaimed) await this.releaseSlot();
      if (left.signal.aborted) return; // nobody is there to be told
      throw err;
    }
    if (left.signal.aborted) {
      upstream.data.destroy();
      if (slotClaimed) await this.releaseSlot();
      return;
    }

    this.logger.debug(`[SSE] proxy upstream connected path=${path} status=${upstream.status}`);

    // Upstream is live: commit the SSE response headers. The client's
    // EventSource needs them to recognise this as a text/event-stream.
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // Nginx: disable proxy buffering for SSE.
    res.flushHeaders();

    const stream = upstream.data;

    // M2: Max-duration timer — force-close orphaned connections after sseMaxDurationMs.
    const maxDurationTimer = setTimeout(() => {
      this.logger.warn('eval-svc SSE max duration reached, closing connection', { path, sseMaxDurationMs: this.sseMaxDurationMs });
      stream.destroy();
      if (!res.writableEnded) res.end();
    }, this.sseMaxDurationMs);

    // HIGH 1 fix (B): idempotency guard so cleanup fires exactly once regardless
    // of how many of the three event paths (res.close, stream.error, stream.end)
    // arrive. Without this, a natural stream completion triggers stream.on('end')
    // AND subsequently res.on('close'), driving the counter to −1.
    // svc-18-F4: only release the slot if we actually claimed one — a fail-open
    // INCR error means no slot was taken and DECR would drive the counter negative.
    // RES-SVC-14: SSE comment-line heartbeat. A quiet eval run emits nothing for
    // minutes at a time, and any intermediary with a 60s idle timeout (ALB,
    // nginx, a corporate proxy) cuts the connection — which the browser then
    // retries, so the symptom is a reconnect loop rather than an error. A `:`
    // line is a comment per the SSE spec: EventSource ignores it entirely, so
    // this cannot be confused with a real event by any client.
    const heartbeatTimer = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, SSE_HEARTBEAT_MS);

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(maxDurationTimer);
      clearInterval(heartbeatTimer);
      // Fire-and-forget DECR; a failed release is reaped by the key TTL and must
      // not throw out of an event-listener callback.
      if (slotClaimed) void this.releaseSlot();
    };

    // Pipe the Node Readable (eval-svc SSE body) directly into the Express Response.
    stream.pipe(res);

    // Clean up when the client disconnects so we don't leak the upstream socket.
    res.on('close', () => {
      this.logger.debug(`[SSE] proxy res.close path=${path}`);
      stream.destroy();
      cleanup();
    });

    stream.on('error', (err: Error) => {
      this.logger.warn('eval-svc SSE stream error', { path, message: err.message });
      cleanup();
      // The stream broke, so ours breaks too: an EventSource connects again after that. An
      // end, also one after an error frame, is what a finished run looks like. (svc-050-03)
      res.destroy();
    });

    stream.on('end', () => {
      this.logger.debug(`[SSE] proxy upstream stream.end path=${path}`);
      cleanup();
    });
  }

  /**
   * ASMISC-6: release one SSE slot from the distributed counter. Clamps a
   * negative result back to 0 (defensive against a double-release racing the
   * TTL reset) and swallows Redis errors — the key TTL is the backstop, and a
   * counter hiccup must never throw out of a cleanup path.
   */
  private async releaseSlot(): Promise<void> {
    try {
      const v = await this.redis.decr(EVAL_SVC_SSE_ACTIVE_KEY);
      if (v < 0) await this.redis.incr(EVAL_SVC_SSE_ACTIVE_KEY); // re-clamp to 0
    } catch (err) {
      this.logger.warn('eval-svc SSE counter DECR failed — TTL will reap', { message: err instanceof Error ? err.message : String(err) });
    }
  }
}
