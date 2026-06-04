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
 *   - EVAL_SVC_SSE_MAX_DURATION_MS (default 300000 / 5 min): forced close to
 *     clean orphaned connections.
 */
import { All, BadRequestException, Controller, ForbiddenException, Logger, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOperation, ApiResponse, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { posix } from 'node:path';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../auth/decorators/permissions.decorator.js';
import { EvalSvcProxyService } from './eval-svc-proxy.service.js';
import { evalSvcConfig } from './eval-svc.config.js';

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
  private sseActiveConnections = 0;

  constructor(private readonly proxy: EvalSvcProxyService) {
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
    let normalizedPath: string;
    try {
      normalizedPath = posix.normalize(decodeURIComponent(stripped)).replace(/\/{2,}/g, '/');
    } catch {
      throw new BadRequestException('malformed path encoding');
    }

    if (normalizedPath === '/internal' || normalizedPath.startsWith('/internal/')) {
      throw new ForbiddenException('internal paths are not proxied');
    }

    // Build query-string params to forward.
    const params = req.query as Record<string, string>;

    const isSSE = SSE_PATH_PATTERN.test(stripped);

    if (isSSE) {
      await this.handleSse(req, res, stripped, params);
    } else {
      await this.handleJson(req, res, stripped, params);
    }
  }

  // ─── JSON/standard pass-through ─────────────────────────────────────

  private async handleJson(req: Request, res: Response, path: string, params: Record<string, string>): Promise<void> {
    const method = req.method.toUpperCase() as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    const body: unknown = ['POST', 'PUT', 'PATCH'].includes(method) ? req.body : undefined;

    // L2: Audit log for mutating requests — forensic trail if eval-svc logs are lost.
    if (method !== 'GET') {
      const userId = (req as Request & { user?: { sub?: string } }).user?.sub;
      this.logger.log('eval-svc proxy', { method, path, userId });
    }

    const cookie = req.headers['cookie'];
    const upstream = await this.proxy.forward({ method, path, params, body, cookie });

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

  private async handleSse(req: Request, res: Response, path: string, params: Record<string, string>): Promise<void> {
    this.logger.debug(`[SSE] proxy handler start path=${path}`);

    // M2: Connection cap — prevent a compromised admin token from pinning sockets.
    if (this.sseActiveConnections >= this.sseMaxConnections) {
      this.logger.warn('eval-svc SSE connection cap exceeded', { sseActiveConnections: this.sseActiveConnections, sseMaxConnections: this.sseMaxConnections });
      res.status(429).json({ message: 'SSE connection limit exceeded. Try again later.' });
      return;
    }

    // HIGH 1 fix (A+B): the increment below is unconditional and runs right before
    // the try, so the catch path can always undo it directly (cleanup is not
    // registered yet at that point). The `cleaned` flag inside `cleanup` makes the
    // three event listeners (req.close / stream.error / stream.end) idempotent —
    // only the first one that fires will decrement the counter; subsequent fires
    // are no-ops.
    this.sseActiveConnections++;

    const method = req.method.toUpperCase() as 'GET' | 'POST';

    // Set SSE headers before piping — the client's EventSource needs them
    // immediately to recognise this as a text/event-stream.
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // Nginx: disable proxy buffering for SSE.
    res.flushHeaders(); // Flush headers before the first event arrives.

    const cookie = req.headers['cookie'];

    let upstream: Awaited<ReturnType<EvalSvcProxyService['forwardStream']>>;
    try {
      upstream = await this.proxy.forwardStream({ method, path, params, cookie });
    } catch (err) {
      // forwardStream threw (e.g. ECONNREFUSED) after we already incremented.
      // Undo the increment now — cleanup has not been registered yet so this is
      // the only place that can do it.
      this.sseActiveConnections--;
      throw err;
    }

    this.logger.debug(`[SSE] proxy upstream connected path=${path} status=${upstream.status}`);

    // If eval-svc returned a non-2xx for the SSE connect, surface it as an error frame.
    if (upstream.status >= 400) {
      this.logger.warn(`eval-svc SSE connect failed: ${upstream.status} ${path}`);
      res.write(`event: error\ndata: ${JSON.stringify({ status: upstream.status })}\n\n`);
      res.end();
      this.sseActiveConnections--;
      return;
    }

    const stream = upstream.data;

    // M2: Max-duration timer — force-close orphaned connections after sseMaxDurationMs.
    const maxDurationTimer = setTimeout(() => {
      this.logger.warn('eval-svc SSE max duration reached, closing connection', { path, sseMaxDurationMs: this.sseMaxDurationMs });
      stream.destroy();
      if (!res.writableEnded) res.end();
    }, this.sseMaxDurationMs);

    // HIGH 1 fix (B): idempotency guard so cleanup fires exactly once regardless
    // of how many of the three event paths (req.close, stream.error, stream.end)
    // arrive. Without this, a natural stream completion triggers stream.on('end')
    // AND subsequently req.on('close'), driving the counter to −1.
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(maxDurationTimer);
      this.sseActiveConnections--;
    };

    // Pipe the Node Readable (eval-svc SSE body) directly into the Express Response.
    stream.pipe(res);

    // Clean up when the client disconnects so we don't leak the upstream socket.
    req.on('close', () => {
      this.logger.debug(`[SSE] proxy req.close path=${path}`);
      stream.destroy();
      cleanup();
    });

    stream.on('error', (err: Error) => {
      this.logger.warn('eval-svc SSE stream error', { path, message: err.message });
      cleanup();
      if (!res.writableEnded) res.end();
    });

    stream.on('end', () => {
      this.logger.debug(`[SSE] proxy upstream stream.end path=${path}`);
      cleanup();
    });
  }
}
