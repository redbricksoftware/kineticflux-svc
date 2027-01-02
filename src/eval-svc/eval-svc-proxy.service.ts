import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GatewayTimeoutException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  RequestTimeoutException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { TOO_MANY_REQUESTS } from '../shared/http/upstreamRetry.js';
import axios, { AxiosError, AxiosInstance, AxiosResponse } from 'axios';
import http from 'node:http';
import type { IncomingMessage } from 'node:http';
import { isEvalSvcEnabled } from '../shared/config/optionalServices.js';
import { evalSvcConfig } from './eval-svc.config.js';
import { gatewayDetail, parseRetryAfterSeconds } from '../shared/http/upstreamRetry.js';

/** For answers that are held in memory. Far more than a page of results has. */
const MAX_ANSWER_BYTES = 20 * 1024 * 1024;

function assertEnabled(): void {
  if (!isEvalSvcEnabled()) throw new NotFoundException({ code: 'EVALS_NOT_CONFIGURED', message: 'This installation runs without eval-svc.' });
}

@Injectable()
export class EvalSvcProxyService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EvalSvcProxyService.name);
  private readonly baseURL: string;
  private readonly internalToken: string;
  private readonly timeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly client: AxiosInstance;

  constructor() {
    const cfg = evalSvcConfig();
    this.baseURL = cfg.baseURL;
    this.internalToken = cfg.internalToken;
    this.timeoutMs = cfg.timeoutMs;
    this.connectTimeoutMs = cfg.connectTimeoutMs;

    // No global timeout — SSE streams are long-lived. Per-call timeout is applied
    // in forward() for JSON requests. forwardStream() explicitly sets timeout: 0.
    //
    // validateStatus is NOT set globally (axios default: throw on non-2xx).
    // This means fromUpstream / toHttp actually run for all non-2xx responses,
    // giving svc control over the error envelope shape returned to the frontend
    // (Option B — see commit message for full rationale).
    this.client = axios.create({
      baseURL: this.baseURL,
      allowAbsoluteUrls: false,
      httpAgent: new http.Agent({ keepAlive: true }),
    });
  }

  onModuleInit(): void {
    this.logger.log('EvalSvcProxyService initialized', { baseURL: this.baseURL });
  }

  onModuleDestroy(): void {
    (this.client.defaults.httpAgent as http.Agent)?.destroy();
  }

  /**
   * Forward a standard JSON request to eval-svc.
   * The validated user identity is forwarded as `X-Kf-User-Id` (ASMISC-18) for
   * user-identity context (e.g. runs.triggeredByUserId); eval-svc additionally
   * requires `Authorization: Bearer ${EVAL_INTERNAL_TOKEN}` for cross-svc auth.
   *
   * A per-call timeout (EVAL_SVC_TIMEOUT_MS, default 15 s) is applied here.
   * It is NOT set on axios.create() because that would close SSE streams.
   */
  async forward<T = unknown>(opts: { method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; params?: Record<string, string | string[]>; body?: unknown; userId?: string }): Promise<{ status: number; data: T; headers: Record<string, string> }> {
    assertEnabled();
    const { method, path, params, body, userId } = opts;
    try {
      const res = await this.client.request<T>({
        method,
        url: path,
        params,
        data: body,
        headers: this.internalHeaders(userId),
        timeout: this.timeoutMs,
        // Not for forwardStream(), which passes the answer on without keeping it.
        maxContentLength: MAX_ANSWER_BYTES,
      });
      return { status: res.status, data: res.data, headers: res.headers as Record<string, string> };
    } catch (err) {
      throw this.toHttp(err, path);
    }
  }

  /**
   * Forward a streaming request to eval-svc (SSE / large response).
   * Caller is responsible for piping `axiosResponse.data` (Node Readable) to
   * the Express response. A refusal of eval-svc is thrown, as by `forward`.
   */
  async forwardStream(opts: { method: 'GET' | 'POST'; path: string; params?: Record<string, string | string[]>; body?: unknown; userId?: string; signal?: AbortSignal }): Promise<AxiosResponse<IncomingMessage>> {
    assertEnabled();
    const { method, path, params, body, userId, signal } = opts;
    // RES-SVC-14: `timeout: 0` (below) is correct for the BODY — an SSE stream
    // lives for the run's duration — but it left the CONNECT phase unbounded
    // too, so a blackholed eval-svc hung this await forever and the browser's
    // EventSource sat on an open, silent socket. Bound only the connect: axios
    // resolves the stream promise when response HEADERS arrive, so clearing the
    // timer in `finally` is exactly "cleared on response-start". A real
    // AbortController rather than `AbortSignal.timeout` for that reason — the
    // latter cannot be cancelled and would later kill the live stream.
    const connectCtrl = new AbortController();
    const connectTimer = setTimeout(() => {
      connectCtrl.abort();
    }, this.connectTimeoutMs);
    // The caller's signal counts for the connect only, like the timer: afterwards the stream is the caller's.
    const abort = (): void => connectCtrl.abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    try {
      const res = await this.client.request<IncomingMessage>({
        method,
        url: path,
        params,
        data: body,
        headers: this.internalHeaders(userId),
        responseType: 'stream',
        signal: connectCtrl.signal,
        // No timeout for streaming endpoints — connection lives for the run duration.
        timeout: 0,
        // The body of a refusal is a stream too, which `toHttp` cannot read.
        validateStatus: () => true,
      });
      if (res.status < 400) return res;
      res.data.destroy();
      throw this.fromUpstream({ ...res, data: undefined }, path);
    } catch (err) {
      throw err instanceof HttpException ? err : this.toHttp(err, path);
    } finally {
      clearTimeout(connectTimer);
      signal?.removeEventListener('abort', abort);
    }
  }

  private internalHeaders(userId?: string): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.internalToken}`,
    };
    // ASMISC-18: forward only the validated user id, never the raw Cookie jar,
    // so no svc-set cookie leaks downstream to eval-svc.
    if (userId) {
      headers['X-Kf-User-Id'] = userId;
    }
    return headers;
  }

  private toHttp(err: unknown, path: string): HttpException {
    if (err instanceof AxiosError) {
      // RES-SVC-14: ERR_CANCELED is how axios surfaces the forwardStream
      // connect-phase abort. It is a timeout by any other name, so it maps to
      // 504 rather than falling through to the generic 502.
      if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT' || err.code === 'ERR_CANCELED') {
        this.logger.warn(`eval-svc timeout on ${path} (${err.code ?? 'unknown'})`);
        return new GatewayTimeoutException(gatewayDetail('eval-svc timed out'), 'eval-svc timeout');
      }
      if (err.response) return this.fromUpstream(err.response, path);
      this.logger.warn(`eval-svc network error on ${path}: ${err.message}`);
      return new BadGatewayException(gatewayDetail('eval-svc is unreachable'), 'eval-svc unreachable');
    }
    this.logger.error(err);
    return new BadGatewayException(gatewayDetail('eval-svc is unreachable'), 'eval-svc unreachable');
  }

  private fromUpstream(res: AxiosResponse, path: string): HttpException {
    const body = (res.data ?? {}) as { code?: string; message?: string };
    // RES-SVC-14: the fallback message no longer interpolates `path`. Together
    // with dropping `upstreamPath` from the detail below, that keeps org-scoped
    // paths (and the UUIDs in them) out of caller-facing bodies — the filter's
    // UUID redaction only runs in production-like envs, so this cannot rely on
    // it. The path stays in the log lines, where it is actually useful.
    const message = body.message ?? `eval-svc returned ${res.status.toString()}`;
    const retryAfterSeconds = parseRetryAfterSeconds(res.headers);

    if (res.status >= 500) {
      // L1: Do not surface eval-svc internal body on 5xx — it may contain stack
      // traces or internal paths. Surface only the metadata callers need for
      // diagnostics; keep the raw body server-side in logs.
      this.logger.error('eval-svc 5xx', { upstreamStatus: res.status, upstreamPath: path, body });
      // RES-SVC-14: 503 is a load-shedding signal, not an "eval-svc is broken"
      // signal — collapsing it into 502 (the old `>= 500` catch-all) destroyed
      // both the distinction and any Retry-After the upstream sent. Nest drops
      // the description when the first constructor arg is an object, so
      // `message` has to live INSIDE the detail or the UI reads nothing on
      // exactly the failure users most need explained.
      if (res.status === 503) {
        return new ServiceUnavailableException({ ...gatewayDetail(message), upstreamStatus: res.status, ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) }, message);
      }
      return new BadGatewayException({ ...gatewayDetail(message), upstreamStatus: res.status }, message);
    }

    // 4xx: surface full body — these are legitimate validation errors the caller needs.
    const detail = { ...body, upstreamStatus: res.status };
    switch (res.status) {
      case 400:
        return new BadRequestException(detail, message);
      case 401:
        return new UnauthorizedException(detail, message);
      case 403:
        return new ForbiddenException(detail, message);
      case 404:
        return new NotFoundException(detail, message);
      case 408:
        // RES-SVC-14: upstream said the REQUEST timed out — a caller-actionable
        // 408, not a gateway failure.
        return new RequestTimeoutException(detail, message);
      case 409:
        return new ConflictException(detail, message);
      case TOO_MANY_REQUESTS:
        // RES-SVC-14: pass the rate-limit signal (and its Retry-After) through
        // instead of relabelling it 502 — a client that sees 502 retries
        // immediately and makes the overload worse.
        return new HttpException({ ...detail, ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) }, TOO_MANY_REQUESTS);
      default:
        return new BadGatewayException({ ...gatewayDetail(message), upstreamStatus: res.status }, message);
    }
  }
}
