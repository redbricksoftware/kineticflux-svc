import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException, GatewayTimeoutException, HttpException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, UnauthorizedException } from '@nestjs/common';
import axios, { AxiosError, AxiosInstance, AxiosResponse } from 'axios';
import http from 'node:http';
import type { IncomingMessage } from 'node:http';
import { evalSvcConfig } from './eval-svc.config.js';

@Injectable()
export class EvalSvcProxyService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EvalSvcProxyService.name);
  private readonly baseURL: string;
  private readonly internalToken: string;
  private readonly timeoutMs: number;
  private readonly client: AxiosInstance;

  constructor() {
    const cfg = evalSvcConfig();
    this.baseURL = cfg.baseURL;
    this.internalToken = cfg.internalToken;
    this.timeoutMs = cfg.timeoutMs;

    // No global timeout — SSE streams are long-lived. Per-call timeout is applied
    // in forward() for JSON requests. forwardStream() explicitly sets timeout: 0.
    //
    // validateStatus is NOT set globally (axios default: throw on non-2xx).
    // This means fromUpstream / toHttp actually run for all non-2xx responses,
    // giving svc control over the error envelope shape returned to the frontend
    // (Option B — see commit message for full rationale).
    this.client = axios.create({
      baseURL: this.baseURL,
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
    const { method, path, params, body, userId } = opts;
    try {
      const res = await this.client.request<T>({
        method,
        url: path,
        params,
        data: body,
        headers: this.internalHeaders(userId),
        timeout: this.timeoutMs,
      });
      return { status: res.status, data: res.data, headers: res.headers as Record<string, string> };
    } catch (err) {
      throw this.toHttp(err, path);
    }
  }

  /**
   * Forward a streaming request to eval-svc (SSE / large response).
   * Caller is responsible for piping `axiosResponse.data` (Node Readable) to
   * the Express response.
   */
  async forwardStream(opts: { method: 'GET' | 'POST'; path: string; params?: Record<string, string | string[]>; body?: unknown; userId?: string }): Promise<AxiosResponse<IncomingMessage>> {
    const { method, path, params, body, userId } = opts;
    try {
      return await this.client.request<IncomingMessage>({
        method,
        url: path,
        params,
        data: body,
        headers: this.internalHeaders(userId),
        responseType: 'stream',
        // No timeout for streaming endpoints — connection lives for the run duration.
        timeout: 0,
        // For streams we want axios to resolve regardless of status so the caller
        // can inspect upstream.status and emit a well-formed SSE error frame.
        validateStatus: () => true,
      });
    } catch (err) {
      throw this.toHttp(err, path);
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
      if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT') {
        this.logger.warn(`eval-svc timeout on ${path}`);
        return new GatewayTimeoutException({ upstreamPath: path }, 'eval-svc timeout');
      }
      if (err.response) return this.fromUpstream(err.response, path);
      this.logger.warn(`eval-svc network error on ${path}: ${err.message}`);
      return new BadGatewayException({ upstreamPath: path }, 'eval-svc unreachable');
    }
    this.logger.error(err);
    return new BadGatewayException({ upstreamPath: path }, 'eval-svc unreachable');
  }

  private fromUpstream(res: AxiosResponse, path: string): HttpException {
    const body = (res.data ?? {}) as { code?: string; message?: string };
    const message = body.message ?? `eval-svc ${res.status} on ${path}`;

    if (res.status >= 500) {
      // L1: Do not surface eval-svc internal body on 5xx — it may contain stack
      // traces or internal paths. Surface only the metadata callers need for
      // diagnostics; keep the raw body server-side in logs.
      this.logger.error('eval-svc 5xx', { upstreamStatus: res.status, upstreamPath: path, body });
      const detail = { upstreamStatus: res.status, upstreamPath: path };
      return new BadGatewayException(detail, message);
    }

    // 4xx: surface full body — these are legitimate validation errors the caller needs.
    const detail = { ...body, upstreamStatus: res.status, upstreamPath: path };
    switch (res.status) {
      case 400:
        return new BadRequestException(detail, message);
      case 401:
        return new UnauthorizedException(detail, message);
      case 403:
        return new ForbiddenException(detail, message);
      case 404:
        return new NotFoundException(detail, message);
      case 409:
        return new ConflictException(detail, message);
      default:
        return new BadGatewayException(detail, message);
    }
  }
}
