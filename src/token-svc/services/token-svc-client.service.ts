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
  RequestTimeoutException,
  ServiceUnavailableException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosError, AxiosInstance, AxiosResponse } from 'axios';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { pathSegment } from '../../shared/http/pathSegment.js';
import { gatewayDetail, parseRetryAfterSeconds, TOO_MANY_REQUESTS } from '../../shared/http/upstreamRetry.js';
import type { CreditCapWindowENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { CreditPegCurrentDTO } from '../dto/index.js';
import type { CreditVerdictDTO, MeterEventResponseDTO, PostAdminMeterEventDTO } from '@redbricksoftware/token-svc-sdk/types';
import type { CrossOrgCostSummaryDTO } from '@kineticflux/shared-dto/cost/platformCostUsage.dto';
import type { TierRoutingViewDTO } from '@kineticflux/shared-dto/tiers/tierRouting.dto';
import type { ModelCapabilityDTO } from '@kineticflux/shared-dto/tiers/modelCapability.dto';
import type { ServedModelDTO } from '@kineticflux/shared-dto/tiers/servedModel.dto';
import { cleanAndCut } from '../../shared/cleanAndCut.js';
import { toAdminUsageBody, type UsageRecord } from '../usage/usageRecord.js';

/**
 * What became of a credit hold that was named for settlement — the verdict
 * token-svc's `CreditReservationService.consumeIn` reached.
 *
 * `expired` (TOK-BUG-012) is the load-bearing one: the reaper had ALREADY
 * reclaimed the hold, so its capacity was handed back and may already belong to
 * another reservation. `consumed` is the ordinary transition and `noop` covers
 * an unknown, released or already-settled handle.
 */
export type CreditHoldStatus = 'consumed' | 'expired' | 'noop';

const CREDIT_HOLD_STATUSES: readonly string[] = ['consumed', 'expired', 'noop'];

/**
 * Narrow token-svc's `creditHoldStatus` to the union svc declares, or to `null`
 * for "no verdict".
 *
 * Three inputs land on null, and keeping them indistinguishable is deliberate —
 * none of them is a verdict a caller can act on:
 *  - `null`, which both token-svc usage surfaces send (`?? null`) when no hold
 *    was named, on an idempotent replay, or when metering is off;
 *  - ABSENT, which is what a token-svc older than `4b3e49f` sends, so an
 *    out-of-order deploy degrades to exactly the behaviour svc had before this
 *    field existed rather than to a fabricated verdict;
 *  - an UNRECOGNIZED string. Like `blockedBy` on the reserve response, this set
 *    is token-svc-owned and may grow; the declared type here is closed, so a
 *    value svc does not know must not be smuggled through it.
 *
 * It never throws: the charge has landed, and only the verdict is missing.
 */
function creditHoldStatusOf({ creditHoldStatus: raw }: { creditHoldStatus?: unknown }): CreditHoldStatus | null {
  return typeof raw === 'string' && CREDIT_HOLD_STATUSES.includes(raw) ? (raw as CreditHoldStatus) : null;
}

export interface RecordUsageAdminResponse {
  /**
   * The recorded usage event's id, or `null` when token-svc accepted the
   * submission without minting an event.
   *
   * There is exactly one such case: `METERING_ENABLED === 'false'`, where
   * `UsageService.record` short-circuits to `{ event: null, skipped: true }` and
   * `AdminUsageController` serializes an EXPLICIT `id: null` alongside zeroed
   * costs. It is not an error and not a 4xx — the submission was accepted and
   * there is nothing left to send. (token-svc also puts a `skipped: true` on
   * that body; svc does not declare it, because `id === null` is the same
   * statement and a second spelling of it could only drift.)
   *
   * `null` therefore means "no usage event to reference", and every caller
   * already treats it that way: `runEventsConsumer` leaves the vertex row's
   * `usageEventId` null, both retry paths skip their backfill, and
   * `replayRejection` resolves the record with a null id — the same outcome its
   * connector twin documents for `{ skipped: true }`.
   */
  id: string | null;
  replayed: boolean;
  /** Null when token-svc has no price for the model: the usage is kept, its cost is unknown. (D100) */
  costCents: string | null;
  costUsd: string | null;
  /**
   * The fate of a `creditReservationId` named on the usage body, since token-svc
   * `4b3e49f`. `null` means "no verdict" — see {@link creditHoldStatusOf} for
   * the three ways that happens.
   *
   * A settling caller should treat `expired` as: the charge landed and is billed
   * correctly (the PLATFORM arm prices credits from the event's own cost, not
   * from the hold), but the netting was lost and this org may now be over its
   * cap, because the capacity it was holding went back to the pool mid-work.
   * There is nothing to undo — the money is spent — so it is an operational
   * signal, not an error.
   */
  creditHoldStatus: CreditHoldStatus | null;
}

/**
 * WS-D/R4 — token-svc's credit reservation (hold) lifecycle, as served by
 * token-svc `c6ff162`. Declared locally rather than imported from shared-dto
 * because token-svc keeps `CreditReserveBlockerENUM` and the four result shapes
 * in its OWN module, since the DTOs they type are token-svc-owned. Promote to
 * shared-dto if/when it does.
 *
 * Lifecycle: `reserveCredits` → (`extendCredits` heartbeat while the work runs)
 * → settle by either naming the hold on the usage POST (atomic in-transaction
 * netting, TOK-BUG-038) or `consumeCredits`/`releaseCredits`.
 *
 * UNITS: credits are micro-credits (1 credit = 1_000_000). Since FLUX-UX-1 C3
 * retired the cents dimension, this is the only reservation ledger svc holds
 * against.
 */
export interface ReserveCreditResponse {
  /** false when the org has no credit policy — proceed without a hold. */
  configured: boolean;
  canProceed: boolean;
  /** Non-null iff `configured && canProceed`. A refusal ALWAYS carries null. */
  reservationId: string | null;
  /**
   * OPEN string set — deliberately not typed as an enum. token-svc's
   * `CreditReserveBlockerENUM` (CREDITS | BILLING | IDEMPOTENCY_REPLAYED |
   * IDEMPOTENCY_MISMATCH | STALE_PERIOD) is a superset of shared-dto's
   * `TokenBudgetBlockerENUM`, is token-svc-local, and may grow again. Callers
   * must handle an unrecognized value rather than assume exhaustiveness; see
   * `BudgetGate.reserveCredits`.
   */
  blockedBy: string | null;
  /** With CREDITS: the limit that refused, that of the day, of the week or of the billing period. */
  boundWindow?: CreditCapWindowENUM | null;
  billingMode: string;
  /** All credit amounts below are WHOLE credits as integer strings (bigint-derived). */
  allotmentCredits: string;
  grantedCredits: string;
  spentCredits: string;
  /** Includes this reservation when it was granted. */
  heldCredits: string;
  /** granted − spent − held; may be NEGATIVE under postpaid overage. */
  remainingCredits: string;
  overageCapCredits: string | null;
  effectiveLimitCredits: string;
}

/**
 * `extended` slides the hold's expiry to `min(periodEnd, now + maxHoldMs)`.
 * There is no cap on how many times it may be called — the only ceiling is the
 * billing period end, so no heartbeat can push a hold past the period it gates.
 * `expired` is TERMINAL: token-svc has no un-expire path.
 */
export interface CreditExtendResponse {
  extended: boolean;
  status: 'extended' | 'expired' | 'noop';
  /** ISO-8601, or null on a non-`extended` status. */
  expiresAt: string | null;
}

/**
 * `expired` means the reaper reclaimed the hold and its capacity may ALREADY be
 * re-reserved by someone else — it is not a benign duplicate. Callers must
 * re-gate and must not bill against it. `noop` covers unknown/released/
 * already-consumed and is safely idempotent.
 */
export interface CreditConsumeResponse {
  consumed: boolean;
  status: CreditHoldStatus;
}

/** Release has no `expired` arm — token-svc folds expired into `noop` here. */
export interface CreditReleaseResponse {
  released: boolean;
  status: 'released' | 'noop';
}

/**
 * Upstream error bodies are small JSON `{ code, message }` documents. Read at
 * most this much of one — the cap bounds the READ itself, not a buffer that has
 * already been filled, because a broken or hostile upstream can stream an error
 * body without ever ending it.
 */
const ERROR_BODY_MAX_BYTES = 8 * 1024;

/**
 * …and never wait longer than this for one. The axios request timeout is
 * already spent by the time response headers land, so a stalled error body
 * would otherwise hang the caller indefinitely.
 */
const ERROR_BODY_DRAIN_MS = 2_000;

/**
 * Default axios request timeout when `TOKEN_SVC_TIMEOUT_MS` is unset or
 * malformed. It must be a finite positive number — axios treats `0`/`NaN` as
 * "no timeout", which would silently defeat the {@link GatewayTimeoutException}
 * mapping in `toHttp` and the 2s error-body drain deadline.
 */
const DEFAULT_TOKEN_SVC_TIMEOUT_MS = 10_000;

/**
 * RES-SVC-14: bounds for the two CSV export streams.
 *
 * axios's `timeout` stops applying once response HEADERS arrive, so a stalled
 * upstream mid-CSV held three things open indefinitely — the browser's
 * connection, an svc socket, and a keep-alive socket to token-svc — with no
 * error anywhere. IDLE bounds the gap between chunks (a large export is slow
 * but never silent for 30s); MAX_DURATION bounds the whole transfer so a
 * pathologically slow trickle can't hold the trio open forever either.
 *
 * Both destroy the upstream Readable, which both CSV controllers already treat
 * as an upstream error: 502 while headers are still retractable, an abrupt
 * destroy (truncated body) once they are on the wire.
 */
export const CSV_STREAM_IDLE_TIMEOUT_MS = 30_000;
export const CSV_STREAM_MAX_DURATION_MS = 10 * 60_000;

/**
 * A Readable arrives as `response.data` on the `responseType: 'stream'` route.
 * Duck-typed as well as `instanceof`-checked so a stream handed back by a mock
 * adapter is caught too — the point is that no stream-shaped value ever reaches
 * the detail spread in `fromUpstream`.
 */
function isNodeReadable(value: unknown): value is Readable {
  if (value instanceof Readable) return true;
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<Readable>;
  return typeof candidate.pipe === 'function' && typeof candidate.destroy === 'function' && typeof candidate.on === 'function';
}

/**
 * Only a plain object may be spread into an HttpException detail. A stream, a
 * Buffer, an array, or a scalar collapses to "no body", so the message falls
 * back to the synthesized `token-svc <status> on <path>` form instead of
 * producing a detail nobody can serialize (a live IncomingMessage) or a
 * char-indexed object (a string).
 */
function plainBody(data: unknown): Record<string, unknown> & { code?: string; message?: string } {
  if (data === null || typeof data !== 'object' || Array.isArray(data) || Buffer.isBuffer(data) || isNodeReadable(data)) return {};
  return data as Record<string, unknown>;
}

const isId = (value: unknown): boolean => typeof value === 'string' && value !== '';
const isVerdict = ({ configured, canProceed }: Record<string, unknown>): boolean => typeof configured === 'boolean' && typeof canProceed === 'boolean';

/** A wrong key fails every request, so it is said once in this time. */
const KEY_REFUSED_EVERY_MS = 60_000;

@Injectable()
export class TokenSvcClientService implements OnModuleDestroy {
  private readonly logger = new Logger(TokenSvcClientService.name);
  private readonly client: AxiosInstance;
  /**
   * Validated at construction (roulette 1-3): the admin key is required for
   * every admin route this client exposes, so a missing value is a boot-time
   * misconfiguration, not a per-request condition. Holding it here means
   * `adminHeaders()` can never throw synchronously as a `run()` argument and
   * escape run()'s try/catch as an unmapped 500.
   */
  private readonly adminKey: string;
  private keyRefusedAt = -Infinity;

  constructor(private readonly config: ConfigService) {
    const baseURL = this.config.get<string>('TOKEN_SVC_BASE_URL');
    if (!baseURL) throw new Error('TOKEN_SVC_BASE_URL is required');
    // roulette 1-3: fail fast at boot on the admin key too, matching the
    // baseURL check above (svc's "required config ⇒ throw in constructor"
    // posture). fail-closed — svc must not start with a broken token-svc auth.
    const adminKey = this.config.get<string>('TOKEN_SVC_ADMIN_KEY');
    if (!adminKey) throw new Error('TOKEN_SVC_ADMIN_KEY is required');
    this.adminKey = adminKey;
    // roulette 1-2: parse + validate the timeout. `Number('')` is 0 and
    // `Number('abc')` is NaN — axios treats both as NO timeout, so guard for a
    // finite positive value and fall back to the default otherwise.
    const parsedTimeout = Number(this.config.get<string>('TOKEN_SVC_TIMEOUT_MS'));
    const timeout = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : DEFAULT_TOKEN_SVC_TIMEOUT_MS;
    // svc-34-F5: configure keep-alive for BOTH http and https so connection
    // pooling works regardless of the TOKEN_SVC_BASE_URL scheme.
    this.client = axios.create({
      baseURL,
      timeout,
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

  /**
   * Records one LLM call. A caller that holds credits for it names the hold here: token-svc
   * settles it together with the charge, and says in `creditHoldStatus` what became of it.
   * See {@link creditHoldStatusOf} for why that is not taken as it comes.
   */
  async recordUsageAdmin(record: UsageRecord): Promise<RecordUsageAdminResponse> {
    const raw = await this.answered<Omit<RecordUsageAdminResponse, 'creditHoldStatus'> & { creditHoldStatus?: unknown }>('/v1/admin/usage', toAdminUsageBody(record), ({ id }) => id === null || isId(id));
    return { ...raw, creditHoldStatus: creditHoldStatusOf(raw) };
  }

  /** Counts something that is not an LLM call. Repeating a key adds nothing. Use `UsageMetersService`. */
  recordMeterEventAdmin(event: PostAdminMeterEventDTO): Promise<MeterEventResponseDTO> {
    return this.answered<MeterEventResponseDTO>('/v1/admin/meter-events', event, ({ id }) => isId(id));
  }

  /**
   * Flux D Task 8 — read-only credit verdict for the org's current billing
   * period (backed by `CreditGateService.creditVerdict`, Task 5). No
   * reservation, just a check. `remainingCredits` may be a negative string under
   * postpaid overage — that is expected, not an error.
   */
  async creditCheck(orgId: string, signal?: AbortSignal): Promise<CreditVerdictDTO> {
    return this.answered<CreditVerdictDTO>(`/v1/admin/organizations/${pathSegment('orgId', orgId)}/credit/check`, {}, isVerdict, signal);
  }

  /**
   * WS-D/R4b — the currently-effective credit peg (USD value of one credit, in
   * micro-cents). Platform-wide, not org-scoped.
   *
   * svc needs it to denominate a credit RESERVATION in the same units token-svc
   * will use to charge: the PLATFORM arm prices credits from the event's actual
   * cost at the peg resolved at `occurredAt`, so a hold priced any other way
   * would be systematically wrong. See `creditEstimate.ts`.
   *
   * The admin proxy controller already exposes this route; this is the typed
   * client method the reservation path calls directly.
   */
  getCreditPeg(signal?: AbortSignal): Promise<CreditPegCurrentDTO> {
    return this.run<CreditPegCurrentDTO>('GET', '/v1/admin/credit/peg', { headers: this.adminHeaders(), signal });
  }

  /**
   * WS-D/R4 — atomically hold `amountCreditsMicro` (MICRO-credits, integer
   * string) against the org's credit allotment for the current billing period.
   * Same in-band-refusal contract as {@link reserveBudget}: over-allotment is a
   * 200 with `canProceed:false`, not a 4xx.
   *
   * `idempotencyKey` is scoped to (orgId, key) and is how a retried reserve
   * avoids taking a second hold. A key that matches a row which is no longer
   * `held`, is from a different period, or was taken for a different amount is
   * REFUSED (blockedBy IDEMPOTENCY_REPLAYED / STALE_PERIOD /
   * IDEMPOTENCY_MISMATCH respectively) rather than silently granted — so the
   * key must be unique per logical unit of work, not per process attempt.
   */
  async reserveCredits(orgId: string, amountCreditsMicro: string, idempotencyKey?: string, signal?: AbortSignal): Promise<ReserveCreditResponse> {
    return this.answered<ReserveCreditResponse>(`/v1/admin/organizations/${pathSegment('orgId', orgId)}/credit/reserve`, { amountCreditsMicro, ...(idempotencyKey ? { idempotencyKey } : {}) }, isVerdict, signal);
  }

  /**
   * WS-D/R4 — heartbeat a live hold so token-svc's absolute max-hold TTL
   * (`CREDIT_RESERVATION_MAX_HOLD_MS`, 15 min by default) does not reclaim it
   * mid-work. Idempotent by state machine — there is no idempotency key and
   * repeating it only slides `expiresAt` forward. Drive it from
   * {@link CreditHoldHeartbeat} rather than calling it ad hoc.
   */
  async extendCredits(orgId: string, reservationId: string, signal?: AbortSignal): Promise<CreditExtendResponse> {
    return this.adminPost<CreditExtendResponse>(`/v1/admin/organizations/${pathSegment('orgId', orgId)}/credit/extend`, { reservationId }, undefined, signal);
  }

  /**
   * WS-D/R4 — settle a hold as spent WITHOUT a usage POST.
   *
   * Use this ONLY for a holder that has no usage POST to name the hold on. When
   * there IS one, name `creditReservationId` on that body instead: it nets the
   * hold against the charge inside token-svc's own transaction, where this is a
   * separate round-trip that briefly double-counts.
   *
   * It used to have a second reason to exist — "the caller needs the `expired`
   * signal, which the usage path discards" — and that is no longer true. Since
   * token-svc `4b3e49f` the usage response carries `creditHoldStatus`, so the
   * verdict arrives on the POST the caller was already making. Nothing in svc
   * settles this way today; if you are reaching for it to learn a hold's fate,
   * read {@link RecordUsageAdminResponse.creditHoldStatus} instead.
   */
  async consumeCredits(orgId: string, reservationId: string, signal?: AbortSignal): Promise<CreditConsumeResponse> {
    return this.adminPost<CreditConsumeResponse>(`/v1/admin/organizations/${pathSegment('orgId', orgId)}/credit/consume`, { reservationId }, undefined, signal);
  }

  /**
   * WS-D/R4 — hand a hold's capacity back on abort/failure. Idempotent.
   *
   * svc-09-F3 (F1): accepts an `AbortSignal` like the other credit round-trips so
   * `BudgetGate.releaseCredits` can 2s-race it and have the abort actually cancel
   * the HTTP call — release is awaited on turn/diagnosis cleanup paths, so
   * without this a TCP-hung release idled the full axios default (10s).
   */
  async releaseCredits(orgId: string, reservationId: string, signal?: AbortSignal): Promise<CreditReleaseResponse> {
    return this.adminPost<CreditReleaseResponse>(`/v1/admin/organizations/${pathSegment('orgId', orgId)}/credit/release`, { reservationId }, undefined, signal);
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
      // roulette 1-1a: encode the interpolated segment. `tierKey` can reach here
      // from free-form flow-graph vertex data (StaticNeedValidationService), so a
      // crafted `../`-bearing value would otherwise be normalized by axios'
      // `new URL()` into a DIFFERENT admin route while still carrying X-Admin-Key.
      // (The graph-level enum-membership check is the paired defense.)
      return await this.adminGet<TierRoutingViewDTO>(`/v1/tier-routing/${pathSegment('tierKey', tierKey)}/resolve`, versionPin ? { versionPin } : undefined);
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
  async getServedModelsForRun(orgId: string, flowRunId: string): Promise<{ items: ServedModelDTO[]; nextCursor: string | null }> {
    return this.adminGet(`/v1/admin/organizations/${pathSegment('orgId', orgId)}/usage/flow-runs/${pathSegment('flowRunId', flowRunId)}/served-models`);
  }

  // `async` (roulette 1-3): so a throw while building the headers becomes a
  // REJECTED promise a caller's `.catch` sees, not a synchronous throw — and
  // `orgHeaders` throws a mapped HttpException, not a bare Error.
  async orgGet<T = unknown>(path: string, orgKey: string, params?: Record<string, unknown>): Promise<T> {
    return this.run<T>('GET', path, { params, headers: this.orgHeaders(orgKey) });
  }
  async orgPost<T = unknown>(path: string, orgKey: string, body?: unknown): Promise<T> {
    return this.run<T>('POST', path, { data: body, headers: this.orgHeaders(orgKey) });
  }

  async adminStream(path: string, params?: Record<string, unknown>): Promise<AxiosResponse<Readable>> {
    try {
      const res = await this.client.request<Readable>({
        method: 'GET',
        url: path,
        params,
        headers: this.adminHeaders(),
        responseType: 'stream',
        validateStatus: (status) => status >= 200 && status < 300,
      });
      this.armCsvStreamWatchdogs(res.data, path);
      return res;
    } catch (err) {
      throw await this.toHttpFromStream(err, path);
    }
  }

  async adminPostStream(path: string, body: unknown, signal?: AbortSignal): Promise<AxiosResponse<Readable>> {
    try {
      const res = await this.client.request<Readable>({
        method: 'POST',
        url: path,
        data: body,
        headers: this.adminHeaders(),
        responseType: 'stream',
        timeout: 120_000,
        signal,
        validateStatus: (status) => status >= 200 && status < 300,
      });
      this.armStreamWatchdogs(res.data, path, 'POST');
      return res;
    } catch (err) {
      throw await this.toHttpFromStream(err, path);
    }
  }

  /**
   * RES-SVC-14: bound a CSV or streaming POST response body that axios's
   * request timeout no longer covers (it stops applying once headers arrive).
   * Destroying the Readable is the signal controllers already handle via their
   * existing `'error'` listeners.
   */
  private armCsvStreamWatchdogs(stream: Readable, path: string): void {
    this.armStreamWatchdogs(stream, path, 'CSV');
  }

  private armStreamWatchdogs(stream: Readable, path: string, label: 'CSV' | 'POST'): void {
    const maxDuration = setTimeout(() => {
      this.logger.warn(`token-svc ${label} stream exceeded ${CSV_STREAM_MAX_DURATION_MS.toString()}ms on ${path} — destroying`);
      stream.destroy(new Error(`token-svc ${label} stream exceeded its maximum duration`));
    }, CSV_STREAM_MAX_DURATION_MS);
    // Don't hold the event loop open on a stream that outlives its request.
    maxDuration.unref();
    stream.once('close', () => {
      clearTimeout(maxDuration);
    });
    stream.once('end', () => {
      clearTimeout(maxDuration);
    });

    // `setTimeout` exists on http.IncomingMessage (it arms the underlying
    // socket), not on Readable generally — duck-type so a mocked stream in a
    // unit spec simply skips the idle arm instead of throwing.
    const withTimeout = stream as Readable & { setTimeout?: (ms: number, cb: () => void) => unknown };
    if (typeof withTimeout.setTimeout === 'function') {
      withTimeout.setTimeout(CSV_STREAM_IDLE_TIMEOUT_MS, () => {
        this.logger.warn(`token-svc ${label} stream idle for ${CSV_STREAM_IDLE_TIMEOUT_MS.toString()}ms on ${path} — destroying`);
        stream.destroy(new Error(`token-svc ${label} stream idle timeout`));
      });
    }
  }

  /**
   * Stream-aware {@link toHttp}. This route asks for `responseType: 'stream'`
   * with a 2xx-only validateStatus, so EVERY non-2xx reply (an unknown
   * exportId 404s straight from the admin UI) lands here with a live Readable
   * as `err.response.data`. That stream must be turned into a plain body before
   * it reaches `fromUpstream`: a real `http.IncomingMessage`'s own properties
   * are circular (socket → _httpMessage → res → socket), so spreading it into
   * the exception detail made GlobalExceptionFilter's `JSON.stringify` throw
   * and its cycle-blind `redact()` walk recurse without bound — and leaving the
   * body unread pinned the keep-alive socket.
   */
  private async toHttpFromStream(err: unknown, path: string): Promise<HttpException> {
    if (err instanceof AxiosError && err.response && isNodeReadable(err.response.data)) {
      const body = await this.readErrorBody(err.response.data);
      return this.fromUpstream({ status: err.response.status, data: body, headers: err.response.headers }, path);
    }
    return this.toHttp(err, path);
  }

  /**
   * Bounded read of a streamed error body, followed by an unconditional
   * destroy so the upstream socket is released on every path. Returns a plain
   * object: the parsed JSON document when the body is one, a truncated text
   * snippet otherwise, `{}` when nothing readable arrived.
   */
  private async readErrorBody(stream: Readable): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    const deadline = setTimeout(() => stream.destroy(new Error('token-svc error-body drain timeout')), ERROR_BODY_DRAIN_MS);
    deadline.unref();
    try {
      for await (const chunk of stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        const room = ERROR_BODY_MAX_BYTES - size;
        if (buf.length >= room) {
          // Abort DURING the read: take what fits and stop pulling, rather than
          // buffering an unbounded body and trimming it afterwards.
          chunks.push(buf.subarray(0, room));
          break;
        }
        chunks.push(buf);
        size += buf.length;
      }
    } catch {
      // Destroyed mid-read (cap, deadline, or socket error) — keep what arrived.
    } finally {
      clearTimeout(deadline);
      stream.destroy();
    }

    const text = Buffer.concat(chunks).toString('utf8').trim();
    if (!text) return {};
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Not JSON (an HTML gateway page, a bare string) — fall through.
    }
    return { message: cleanAndCut(text, 512) };
  }

  /**
   * A POST whose answer decides over money. A proxy that answers 200 with a page of its own has
   * not recorded anything, and has not said that an organization has no limits: such an answer
   * counts as an outage, so that usage is sent again and the credit gate does not open.
   */
  private async answered<T>(path: string, body: unknown, isAnswer: (answer: Record<string, unknown>) => boolean, signal?: AbortSignal): Promise<T> {
    const answer = await this.adminPost<unknown>(path, body, undefined, signal);
    if (isAnswer(plainBody(answer))) return answer as T;
    this.logger.error(`the answer to POST ${path} is not one of token-svc: does TOKEN_SVC_BASE_URL lead to it?`);
    throw new BadGatewayException(gatewayDetail('token-svc gave an answer that cannot be read'), 'token-svc gave an answer that cannot be read');
  }

  private adminHeaders(extra?: Record<string, string>): Record<string, string> {
    // Key is validated (and its presence guaranteed) in the constructor, so this
    // never throws — see the `adminKey` field (roulette 1-3).
    return { 'X-Admin-Key': this.adminKey, ...extra };
  }

  private orgHeaders(orgKey: string): Record<string, string> {
    // roulette 1-3: a missing per-call orgKey is a caller (svc-side) bug. Throw a
    // MAPPED HttpException (500) rather than a bare Error so it never surfaces as
    // a generic unmapped 500; the async orgGet/orgPost wrappers turn this throw
    // into a rejection. Fail-closed — never send an empty `Bearer ` to token-svc.
    if (!orgKey) throw new InternalServerErrorException('orgKey is required');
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

  /**
   * Takes only what it reads — `status` + `data` — so the stream path can hand
   * it a synthesized body (see `toHttpFromStream`) instead of a raw
   * AxiosResponse. `plainBody` is the second line of defence: nothing
   * unspreadable can reach the detail even if a future caller passes one.
   */
  private fromUpstream(res: { status: number; data?: unknown; headers?: unknown }, path: string): HttpException {
    const body = plainBody(res.data);
    // RES-SVC-14: the fallback message no longer interpolates `path`, and
    // `upstreamPath` is gone from every caller-facing detail below. Those paths
    // are org-scoped and carry UUIDs, and the exception filter's UUID redaction
    // runs only in production-like envs — so this cannot lean on it. The path
    // stays in the log lines, which is where it is useful anyway.
    const message = body.message ?? `token-svc returned ${res.status.toString()}`;
    const retryAfterSeconds = parseRetryAfterSeconds(res.headers);

    if (res.status >= 500) {
      // W11 (PATTERN-5XXSTRIP): Do not surface token-svc internal body on 5xx —
      // it may contain stack traces or internal paths. Log it server-side and
      // return only the metadata callers need for diagnostics.
      this.logger.error('token-svc 5xx', { upstreamStatus: res.status, upstreamPath: path, body });
      // RES-SVC-14: 503 is load-shedding, not "token-svc is broken" — the old
      // `>= 500` catch-all relabelled it 502 and dropped any Retry-After. Nest
      // drops the description when the first constructor arg is an object, so
      // `message` has to ride INSIDE the detail to reach a UI at all.
      if (res.status === 503) {
        return new ServiceUnavailableException({ ...gatewayDetail(message), upstreamStatus: res.status, ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) }, message);
      }
      return new BadGatewayException({ ...gatewayDetail(message), upstreamStatus: res.status }, message);
    }

    if (res.status === 401 || (res.status === 403 && /permission/i.test(message))) this.sayKeyIsRefused(res.status, path, message);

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
        // RES-SVC-14: upstream timed the REQUEST out — caller-actionable, not a
        // gateway failure.
        return new RequestTimeoutException(detail, message);
      case 409:
        return new ConflictException(detail, message);
      case TOO_MANY_REQUESTS:
        // RES-SVC-14: preserve the rate-limit signal and its Retry-After. Under
        // the old default arm this became a 502, which callers retry
        // immediately — making the overload worse.
        return new HttpException({ ...detail, ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) }, TOO_MANY_REQUESTS);
      case 422:
        // ROULETTE-2B-FU(c): 422 is in tokenSvcErrorClass's PERMANENT_4XX set
        // (well-formed body, uncatalogued content — resubmitting it can never
        // succeed). Without this arm it fell through to the 502 default, so
        // isPermanentTokenSvcError never observed it and every caller treated a
        // permanent rejection as a transient failure to retry for 24h. Same
        // full-body `detail` shape as the 400 arm.
        return new UnprocessableEntityException(detail, message);
      default:
        return new BadGatewayException({ ...gatewayDetail(message), upstreamStatus: res.status }, message);
    }
  }

  /** Whoever runs svc has to change a setting, which no other line names. Not for the key of an organization. */
  private sayKeyIsRefused(status: number, path: string, message: string): void {
    if (!path.startsWith('/v1/admin/') || Date.now() - this.keyRefusedAt < KEY_REFUSED_EVERY_MS) return;
    this.keyRefusedAt = Date.now();
    const what = status === 401 ? 'does not know this key' : 'does not give this key the right';
    this.logger.error(`TOKEN_SVC_ADMIN_KEY is refused: token-svc ${what} (${status} on ${path}: ${cleanAndCut(String(message), 200)}). Usage is kept and sent again until the key is right.`);
  }

  private toHttp(err: unknown, path: string): HttpException {
    if (err instanceof AxiosError) {
      if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT' || err.code === 'ERR_CANCELED') {
        this.logger.warn(`token-svc timeout on ${path} (${err.code ?? 'unknown'})`);
        return new GatewayTimeoutException(gatewayDetail('token-svc timed out'), 'token-svc timeout');
      }
      if (err.response) return this.fromUpstream(err.response, path);
      this.logger.warn(`token-svc network error on ${path}: ${err.message}`);
      return new BadGatewayException(gatewayDetail('token-svc is unreachable'), 'token-svc unreachable');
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
