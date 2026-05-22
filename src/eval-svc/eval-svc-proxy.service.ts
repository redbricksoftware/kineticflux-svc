import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException, GatewayTimeoutException, HttpException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, UnauthorizedException } from '@nestjs/common';
import axios, { AxiosError, AxiosInstance, AxiosResponse } from 'axios';
import http from 'node:http';
import type { IncomingMessage } from 'node:http';
import { evalSvcConfig } from './eval-svc.config';

@Injectable()
export class EvalSvcProxyService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EvalSvcProxyService.name);
  private readonly baseURL: string;
  private readonly internalToken: string;
  private readonly client: AxiosInstance;

  constructor() {
    const cfg = evalSvcConfig();
    this.baseURL = cfg.baseURL;
    this.internalToken = cfg.internalToken;

    this.client = axios.create({
      baseURL: this.baseURL,
      // Intentionally no global timeout — SSE streams are long-lived.
      validateStatus: () => true, // we forward all status codes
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
   * The user's JWT cookie is forwarded for user-identity context; eval-svc
   * additionally requires `Authorization: Bearer ${EVAL_INTERNAL_TOKEN}` for
   * cross-svc auth.
   */
  async forward<T = unknown>(opts: { method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; params?: Record<string, string>; body?: unknown; cookie?: string }): Promise<{ status: number; data: T; headers: Record<string, string> }> {
    const { method, path, params, body, cookie } = opts;
    try {
      const res = await this.client.request<T>({
        method,
        url: path,
        params,
        data: body,
        headers: this.internalHeaders(cookie),
      });
      return { status: res.status, data: res.data, headers: res.headers as Record<string, string> };
    } catch (err) {
      throw this.toHttp(err as Error, path);
    }
  }

  /**
   * Forward a streaming request to eval-svc (SSE / large response).
   * Caller is responsible for piping `axiosResponse.data` (Node Readable) to
   * the Express response.
   */
  async forwardStream(opts: { method: 'GET' | 'POST'; path: string; params?: Record<string, string>; body?: unknown; cookie?: string }): Promise<AxiosResponse<IncomingMessage>> {
    const { method, path, params, body, cookie } = opts;
    try {
      return await this.client.request<IncomingMessage>({
        method,
        url: path,
        params,
        data: body,
        headers: this.internalHeaders(cookie),
        responseType: 'stream',
        // No timeout for streaming endpoints — connection lives for the run duration.
        timeout: 0,
      });
    } catch (err) {
      throw this.toHttp(err as Error, path);
    }
  }

  private internalHeaders(cookie?: string): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.internalToken}`,
    };
    if (cookie) {
      headers['Cookie'] = cookie;
    }
    return headers;
  }

  private toHttp(err: Error, path: string): HttpException {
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
