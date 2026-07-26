import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GatewayTimeoutException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosError, AxiosInstance, AxiosResponse } from 'axios';
import http from 'node:http';
import https from 'node:https';
import type { Readable } from 'node:stream';
import type { PostAdminUsageDTO } from '../dto/index.js';
import type { PostConnectorUsageDTO } from '@kineticflux/shared-dto/token-svc/postConnectorUsage.dto';
import type { CreditVerdictDTO } from '@kineticflux/shared-dto/token-svc/creditCheck.dto';
import type { CrossOrgCostSummaryDTO } from '@kineticflux/shared-dto/cost/platformCostUsage.dto';
import type { TierRoutingViewDTO } from '@kineticflux/shared-dto/tiers/tierRouting.dto';
import type { ModelCapabilityDTO } from '@kineticflux/shared-dto/tiers/modelCapability.dto';
import type { ServedModelDTO } from '@kineticflux/shared-dto/tiers/servedModel.dto';

export interface RecordUsageAdminResponse {
  id: string;
  replayed: boolean;
  costCents: string;
  costUsd: string;
}

/**
 * ASMISC-2 — atomic budget reservation contract.
 *
 * These shapes describe the token-svc `POST /v1/admin/organizations/:orgId/budget/reserve`
 * and `.../budget/release` endpoints. They are declared locally here (rather
 * than imported from shared-dto) because the token-svc endpoint + the matching
 * `ReserveBudgetDTO`/`BudgetReservationDTO` are being built in a parallel PR.
 * Once shared-dto ships those DTOs, replace these with the imported types.
 *
 * Contract (token-svc MUST match):
 *  - reserve body: { estimatedCostCents: string }  // integer-string cents, ≥ 0
 *  - reserve 200:  ReserveBudgetResponse below
 *      • atomically decrements remaining by estimatedCostCents IFF it fits the
 *        most-constraining active cap; returns canProceed accordingly.
 *      • when canProceed=true a reservationId MUST be returned (used by release).
 *      • when configured=false (no caps) → canProceed=true, reservationId=null.
 *      • blockedBy/remaining/currency mirror BudgetVerdictDTO for the block toast.
 *  - release body: { reservationId: string }  → credits the reserved amount back.
 *      • idempotent: releasing an unknown/expired/already-released id is a 200 no-op.
 */
export interface BudgetCapCents {
  day: string | null;
  week: string | null;
  month: string | null;
  year: string | null;
}

export interface ReserveBudgetResponse {
  /** true when no budget caps are configured for the org. */
  configured: boolean;
  /** true when the reservation fit under every active cap (and was applied). */
  canProceed: boolean;
  /** Present iff canProceed && configured; pass to release() on abort/failure. */
  reservationId: string | null;
  /** Set when canProceed=false: which cap period blocked the reservation. */
  blockedBy: string | null;
  /** true when the post-reservation remaining crossed the warning threshold. */
  warningTriggered: boolean;
  currency: string;
  /** Remaining-after-reservation per period (integer-string cents or null). */
  remaining: { day: string | null; week: string | null; month: string | null; year: string | null };
  /**
   * ASMISC-24 (OPTIONAL): the org's configured cap per period. When token-svc
   * populates this on the block path, svc skips the secondary budget-config
   * round-trip when building the BudgetExceededException. Absent → svc falls
   * back to the GET /budget-config fetch (current behavior).
   */
  cap?: BudgetCapCents;
}

@Injectable()
export class TokenSvcClientService implements OnModuleDestroy {
  private readonly logger = new Logger(TokenSvcClientService.name);
  private readonly client: AxiosInstance;

  constructor(private readonly config: ConfigService) {
    const baseURL = this.config.get<string>('TOKEN_SVC_BASE_URL');
    if (!baseURL) throw new Error('TOKEN_SVC_BASE_URL is required');
    const timeoutRaw = this.config.get<string>('TOKEN_SVC_TIMEOUT_MS') ?? '10000';
    // svc-34-F5: configure keep-alive for BOTH http and https so connection
    // pooling works regardless of the TOKEN_SVC_BASE_URL scheme.
    this.client = axios.create({
      baseURL,
      timeout: Number(timeoutRaw),
      validateStatus: (status) => status >= 200 && status < 500,
      httpAgent: new http.Agent({ keepAlive: true }),
      httpsAgent: new https.Agent({ keepAlive: true }),
    });
  }

  adminGet<T = unknown>(path: string, params?: Record<string, unknown>): Promise<T> {
    return this.run<T>('GET', path, { params, headers: this.adminHeaders() });
  }
  /**
   * Flux Credit Core Workstream C, Task 7 — `extraHeaders` threads an
   * optional caller-supplied header (e.g. `Idempotency-Key`) through to
   * token-svc verbatim, merged alongside the admin-key header.
   */
  adminPost<T = unknown>(path: string, body?: unknown, params?: Record<string, unknown>, signal?: AbortSignal, extraHeaders?: Record<string, string>): Promise<T> {
    return this.run<T>('POST', path, { data: body, params, headers: this.adminHeaders(extraHeaders), signal });
  }
  adminPatch<T = unknown>(path: string, body?: unknown, params?: Record<string, unknown>): Promise<T> {
    return this.run<T>('PATCH', path, { data: body, params, headers: this.adminHeaders() });
  }
  adminPut<T = unknown>(path: string, body?: unknown): Promise<T> {
    return this.run<T>('PUT', path, { data: body, headers: this.adminHeaders() });
  }
  adminDelete<T = unknown>(path: string): Promise<T> {
    return this.run<T>('DELETE', path, { headers: this.adminHeaders() });
  }

  recordUsageAdmin(body: PostAdminUsageDTO): Promise<RecordUsageAdminResponse> {
    return this.adminPost('/v1/admin/usage', body);
  }

  /**
   * ASMISC-2 — atomically reserve `estimatedCostCents` against the org's budget
   * caps BEFORE an LLM call, closing the check-then-use race. token-svc applies
   * the decrement atomically (Redis DECRBY or `UPDATE ... WHERE remaining >= amount`).
   */
  reserveBudget(orgId: string, estimatedCostCents: string, signal?: AbortSignal): Promise<ReserveBudgetResponse> {
    return this.adminPost<ReserveBudgetResponse>(`/v1/admin/organizations/${orgId}/budget/reserve`, { estimatedCostCents }, undefined, signal);
  }

  /**
   * ASMISC-2 — release a previously-acquired reservation (credit the amount back)
   * when the reserved LLM call is aborted or fails before usage is recorded.
   * Idempotent on the token-svc side.
   */
  releaseBudget(orgId: string, reservationId: string): Promise<void> {
    return this.adminPost<void>(`/v1/admin/organizations/${orgId}/budget/release`, { reservationId });
  }

  /**
   * Flux D Task 8 — read-only credit verdict for the org's current billing
   * period (backed by `CreditGateService.creditVerdict`, Task 5). Mirrors the
   * cents-denominated `verdict()`/`reserveBudget()` shape: no reservation, just
   * a check. `remainingCredits` may be a negative string under postpaid
   * overage — that is expected, not an error.
   */
  creditCheck(orgId: string, signal?: AbortSignal): Promise<CreditVerdictDTO> {
    return this.adminPost<CreditVerdictDTO>(`/v1/admin/organizations/${orgId}/credit/check`, {}, undefined, signal);
  }

  recordConnectorUsageAdmin(body: PostConnectorUsageDTO): Promise<{ id?: string; replayed?: boolean; skipped?: boolean }> {
    return this.adminPost('/v1/admin/connector-usage', body);
  }

  /**
   * Flux Credit Core Workstream C, Task 9 — forwards Stripe's webhook to
   * token-svc verbatim. `rawBody` MUST be the exact bytes Stripe signed
   * (svc's `captureRawBody` verify hook, not `JSON.stringify(req.body)`);
   * token-svc recomputes the HMAC over these bytes, so any re-encoding here
   * would break signature verification. Passing a `Buffer` as axios `data`
   * sends it as raw bytes — it is not run through JSON.stringify.
   */
  forwardStripeWebhook(rawBody: Buffer, signature: string): Promise<unknown> {
    return this.run<unknown>('POST', '/v1/admin/billing/stripe/webhook', {
      data: rawBody,
      headers: { ...this.adminHeaders(), 'content-type': 'application/json', 'stripe-signature': signature },
    });
  }

  adminGetCrossOrgCostSummary(asOf?: Date, cursor?: string): Promise<CrossOrgCostSummaryDTO> {
    return this.adminGet<CrossOrgCostSummaryDTO>('/v1/admin/cost/cross-org-summary', {
      asOf: asOf?.toISOString(),
      ...(cursor ? { cursor } : {}),
    });
  }

  /**
   * The PUBLISHED tier-routing view (latest, or a pinned version). token-svc's
   * `TierReadController` 404s when no PUBLISHED version resolves, which `run()`
   * would otherwise surface as a generic NotFoundException; translate that one
   * case to `null` here (same catch-and-sentinel idiom as
   * `OrgKeyResolverService.verifyOrgKnown`) so `TierResolutionService` can throw
   * its own richer `TierNotPublishedError` instead of the bare upstream 404.
   */
  async resolveTierRouting(tierKey: string, versionPin?: string): Promise<TierRoutingViewDTO | null> {
    try {
      return await this.adminGet<TierRoutingViewDTO>(`/v1/tier-routing/${tierKey}/resolve`, versionPin ? { versionPin } : undefined);
    } catch (err) {
      if (err instanceof NotFoundException) return null;
      throw err;
    }
  }

  resolveModelCapabilities(provider: string, modelSlug: string): Promise<ModelCapabilityDTO> {
    return this.adminGet<ModelCapabilityDTO>('/v1/catalog/models/capabilities', { provider, modelSlug });
  }

  /**
   * Flux B Task 20 — per-vertex served-model disclosure rows for a run,
   * sourced from usage_events' actual-served stamps (Task 15). Items are
   * DISTINCT serve identities (vertexId, tierKey, tierVersion, servedProvider,
   * servedModel); a vertex shed to a backup candidate (circuit-breaker) yields
   * two rows — intentional shed observability (spec §10). BYO/non-tier-routed
   * calls are excluded server-side. Caller (ServedModelService) is
   * responsible for the org disclosure-setting gate before calling this.
   */
  getServedModelsForRun(orgId: string, flowRunId: string): Promise<{ items: ServedModelDTO[]; nextCursor: string | null }> {
    return this.adminGet(`/v1/admin/organizations/${orgId}/usage/flow-runs/${flowRunId}/served-models`);
  }

  orgGet<T = unknown>(path: string, orgKey: string, params?: Record<string, unknown>): Promise<T> {
    return this.run<T>('GET', path, { params, headers: this.orgHeaders(orgKey) });
  }
  orgPost<T = unknown>(path: string, orgKey: string, body?: unknown): Promise<T> {
    return this.run<T>('POST', path, { data: body, headers: this.orgHeaders(orgKey) });
  }

  async adminStream(path: string, params?: Record<string, unknown>): Promise<AxiosResponse<Readable>> {
    try {
      return await this.client.request<Readable>({
        method: 'GET',
        url: path,
        params,
        headers: this.adminHeaders(),
        responseType: 'stream',
        validateStatus: (status) => status >= 200 && status < 300,
      });
    } catch (err) {
      throw this.toHttp(err, path);
    }
  }

  private adminHeaders(extra?: Record<string, string>): Record<string, string> {
    const key = this.config.get<string>('TOKEN_SVC_ADMIN_KEY');
    if (!key) throw new Error('TOKEN_SVC_ADMIN_KEY is required');
    return { 'X-Admin-Key': key, ...extra };
  }

  private orgHeaders(orgKey: string): Record<string, string> {
    if (!orgKey) throw new Error('orgKey is required');
    return { Authorization: `Bearer ${orgKey}` };
  }

  private async run<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, cfg: { data?: unknown; params?: Record<string, unknown>; headers: Record<string, string>; signal?: AbortSignal }): Promise<T> {
    try {
      const res = await this.client.request<T>({ method, url: path, ...cfg });
      if (res.status >= 400) throw this.fromUpstream(res, path);
      return res.data;
    } catch (err) {
      if (err instanceof HttpException) throw err;
      throw this.toHttp(err, path);
    }
  }

  private fromUpstream(res: AxiosResponse, path: string): HttpException {
    const body = (res.data ?? {}) as { code?: string; message?: string };
    const message = body.message ?? `token-svc ${res.status} on ${path}`;

    if (res.status >= 500) {
      // W11 (PATTERN-5XXSTRIP): Do not surface token-svc internal body on 5xx —
      // it may contain stack traces or internal paths. Log it server-side and
      // return only the metadata callers need for diagnostics.
      this.logger.error('token-svc 5xx', { upstreamStatus: res.status, upstreamPath: path, body });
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
      case 422:
        // ROULETTE-2B-FU(c): 422 is in tokenSvcErrorClass's PERMANENT_4XX set
        // (well-formed body, uncatalogued content — resubmitting it can never
        // succeed). Without this arm it fell through to the 502 default, so
        // isPermanentTokenSvcError never observed it and every caller treated a
        // permanent rejection as a transient failure to retry for 24h. Same
        // full-body `detail` shape as the 400 arm.
        return new UnprocessableEntityException(detail, message);
      default:
        return new BadGatewayException(detail, message);
    }
  }

  private toHttp(err: unknown, path: string): HttpException {
    if (err instanceof AxiosError) {
      if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT') {
        this.logger.warn(`token-svc timeout on ${path}`);
        return new GatewayTimeoutException({ upstreamPath: path }, 'token-svc timeout');
      }
      if (err.response) return this.fromUpstream(err.response, path);
      this.logger.warn(`token-svc network error on ${path}: ${err.message}`);
      return new BadGatewayException({ upstreamPath: path }, 'token-svc unreachable');
    }
    this.logger.error(err);
    return new InternalServerErrorException();
  }

  onModuleDestroy(): void {
    // svc-34-F5: destroy both agents so the process can exit cleanly in https deployments.
    (this.client.defaults.httpAgent as http.Agent)?.destroy();
    (this.client.defaults.httpsAgent as https.Agent)?.destroy();
  }
}
