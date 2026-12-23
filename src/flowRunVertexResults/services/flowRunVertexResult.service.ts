import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm';
import { FlowRun, FlowRunVertexResult, LOOP_ITERATION_PATH_MAX_LENGTH, LOOP_ITERATION_PATH_PATTERN, type LoopIterationFields, RunEvent, VertexErrorPayload, VertexIOSummary, VertexResultStatusENUM, VertexSkipReason } from '@kineticflux/shared-dto';
import { ProviderSourceENUM } from '@kineticflux/shared-dto/enums/providerSource.enum';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { withStorableText } from '../../shared/storableText.js';
import { FlowRunVertexResultResponseDTO } from '../dto/flowRunVertexResultResponse.dto.js';

/**
 * SVC-PERF-015: `listByRunId` lists every row for a run, and rows key on
 * (flowRunId, vertexId, iterationIndex) — a loop over N items produces N
 * rows for one vertexId, so a run with a large loop can return tens of
 * thousands of rows in one response (memory + serialization cost on svc,
 * heavy browser payload).
 *
 * A hard cap bounds the pathological worst case. This is deliberately a CAP
 * rather than full keyset pagination: the endpoint's wire contract (a bare
 * `FlowRunVertexResultDTO[]`) is consumed by the web run-inspector (an
 * out-of-scope package for this fix) and asserted directly by
 * `test/flowRunVertexResults/flowRunVertexResults.controller.e2e-spec.ts` —
 * switching to a `{items, nextCursor}` envelope would be a breaking wire
 * change requiring coordinated web + e2e updates. 5000 rows is generous
 * relative to the documented "hundreds of vertices in practice" case, so
 * this does not affect any real run while bounding the unbounded-memory risk
 * the finding describes. True cursor pagination remains a valid follow-up if
 * loop sizes routinely approach this bound.
 */
export const VERTEX_RESULTS_LIST_CAP = requirePosIntEnv('VERTEX_RESULTS_LIST_CAP', process.env.VERTEX_RESULTS_LIST_CAP, 5000);

/**
 * Resolve the upsert-key discriminator for one vertex event / payload write.
 *
 * BOTH writers — the run-events Redis consumer (`mapEventToUpsert`) and the
 * payload-write HTTP path (`upsertPayload`) — call this, and that is the point:
 * they key the SAME row, so any divergence in how they derive the key would
 * stop them converging and leave a payload the consumer's row never picks up.
 *
 * A runner that predates the field sends no path. Falling back to
 * `iterationIndex` as text reproduces exactly what such a runner's rows were
 * keyed on before (and what migration 1780400000000 backfilled onto them), so
 * old runners keep working — they just keep the nested-loop collision the path
 * exists to fix, which is unavoidable without a discriminator on the wire.
 *
 * A malformed path is treated as absent rather than thrown on: the HTTP path
 * already rejects one at the DTO (`@Matches(LOOP_ITERATION_PATH_PATTERN)`), and
 * the Redis path has no validation layer, where degrading to the old key beats
 * poisoning the key with attacker-shaped text or dropping the row entirely.
 */
export function resolveLoopIterationPath(candidate: string | null | undefined, iterationIndex: number | null | undefined): string | null {
  if (typeof candidate === 'string' && candidate.length > 0 && candidate.length <= LOOP_ITERATION_PATH_MAX_LENGTH && LOOP_ITERATION_PATH_PATTERN.test(candidate)) {
    return candidate;
  }
  return iterationIndex == null ? null : String(iterationIndex);
}

/**
 * Inputs to the consumer's per-event upsert. The consumer pre-computes these
 * fields from the wire RunEvent + FlowRun snapshot lookup; the service is
 * the dumb writer.
 */
export interface VertexResultUpsertInput {
  organizationId: string;
  flowRunId: string;
  vertexId: string;
  loopVertexId: string | null;
  /** Display value only — see `loopIterationPath` for the key. */
  iterationIndex: number | null;
  /**
   * Upsert-key discriminator: dot-separated outer→inner loop iteration indices
   * ('2.0.7'), or null outside a loop. Resolved via `resolveLoopIterationPath`.
   */
  loopIterationPath: string | null;
  iterationTotal: number | null;
  componentId: string;
  // Nullable at this layer to tolerate callers without a version; the snapshot
  // cache supplies a non-null number (defaulting to 1), and the SQL COALESCE
  // preserves the existing row's value when an event arrives without it.
  componentVersion: number | null;
  vendor: string | null;
  status: VertexResultStatusENUM;
  startedAt: Date | null;
  finishedAt: Date | null;
  // durationMs is a STORED generated column (P4) — derived by Postgres from
  // (finishedAt - startedAt). It is NOT part of the upsert input and is never
  // written by the consumer.
  inputSummary: VertexIOSummary | null;
  outputSummary: VertexIOSummary | null;
  error: VertexErrorPayload | null;
  skipReason: VertexSkipReason | null;
  reusedFromRunId: string | null;
  eventSeq: string;
}

/**
 * Lookup hooks the consumer uses to enrich a wire event with derived fields
 * (componentId + componentVersion from the FlowRun snapshot). Pulled out as
 * an interface so the consumer can pass an LRU-cached implementation while
 * tests can pass synchronous fakes.
 */
export interface FlowRunSnapshotLookup {
  /** Returns the component info for a given (flowRunId, vertexId) or null if the run/vertex is unknown. */
  getComponent(flowRunId: string, vertexId: string): Promise<{ componentId: string; componentVersion: number } | null>;
}

/**
 * Reads the optional loop-iteration fields off a wire RunEvent without an `as`
 * cast. Only the per-vertex terminal members carry `LoopIterationFields`; the
 * content-category members (log/log_truncated/vertex-content-block) do not.
 * `in`-narrowing keys off property presence — a typed discriminator (W12).
 */
function loopFieldsOf(event: RunEvent): LoopIterationFields {
  return {
    loopVertexId: 'loopVertexId' in event ? event.loopVertexId : undefined,
    iterationIndex: 'iterationIndex' in event ? event.iterationIndex : undefined,
    iterationTotal: 'iterationTotal' in event ? event.iterationTotal : undefined,
    loopIterationPath: 'loopIterationPath' in event ? event.loopIterationPath : undefined,
  };
}

/**
 * Maps a wire RunEvent to an upsert input. Pure — no I/O. Returns null when
 * the event type does not warrant a row (e.g. `run-started`, `run-finished`).
 *
 * Status mapping per spec §3.4. Only statuses we observe today are returned.
 */
export function mapEventToUpsert(event: RunEvent, componentId: string, componentVersion: number | null, organizationId: string, eventSeq: string): VertexResultUpsertInput | null {
  // Only per-vertex events produce a row. Loop-iteration markers carry a
  // loopVertexId rather than a vertexId and are surfaced via the run viewer
  // directly — they don't have their own per-vertex result row.
  if (event.type === 'run-started' || event.type === 'run-finished' || event.type === 'loop-iteration-started' || event.type === 'loop-iteration-finished') {
    return null;
  }

  const ts = new Date(event.ts);
  const vendor = componentId.includes('.') ? componentId.split('.')[0] : null;

  // Per-vertex terminal events carry the optional `LoopIterationFields`; the
  // content-category members (log/content) do not. `in`-narrowing reads the
  // fields with no `as` cast (W12) — the discriminator is the property presence.
  const loop = loopFieldsOf(event);

  const base: Omit<VertexResultUpsertInput, 'status' | 'startedAt' | 'finishedAt' | 'inputSummary' | 'outputSummary' | 'error' | 'skipReason' | 'reusedFromRunId'> = {
    organizationId,
    flowRunId: event.runId,
    vertexId: event.vertexId,
    loopVertexId: loop.loopVertexId ?? null,
    iterationIndex: loop.iterationIndex ?? null,
    loopIterationPath: resolveLoopIterationPath(loop.loopIterationPath, loop.iterationIndex),
    iterationTotal: loop.iterationTotal ?? null,
    componentId,
    componentVersion,
    vendor,
    eventSeq,
  };

  switch (event.type) {
    case 'vertex-started':
      return {
        ...base,
        status: VertexResultStatusENUM.BUILDING,
        startedAt: ts,
        finishedAt: null,
        inputSummary: null, // runner does not emit inputSummary yet (spec §10.2)
        outputSummary: null,
        error: null,
        skipReason: null,
        reusedFromRunId: null,
      };
    case 'vertex-built':
      return {
        ...base,
        status: VertexResultStatusENUM.BUILT,
        startedAt: null,
        finishedAt: ts,
        inputSummary: null,
        outputSummary: event.outputSummary ?? null,
        error: null,
        skipReason: null,
        reusedFromRunId: null,
      };
    case 'vertex-failed':
      return {
        ...base,
        status: VertexResultStatusENUM.FAILED,
        startedAt: null,
        finishedAt: ts,
        inputSummary: null,
        outputSummary: null,
        error: {
          errorType: event.error.errorType,
          code: event.error.code ?? null,
          message: event.error.message,
          retryable: event.error.retryable ?? false,
          userMessage: event.error.userMessage ?? null,
        },
        skipReason: null,
        reusedFromRunId: null,
      };
    case 'vertex-failed-handled':
      return {
        ...base,
        status: VertexResultStatusENUM.FAILED_HANDLED,
        startedAt: null,
        finishedAt: ts,
        inputSummary: null,
        outputSummary: null,
        error: {
          errorType: event.error.errorType,
          code: event.error.code ?? null,
          message: event.error.message,
          retryable: event.error.retryable ?? false,
          userMessage: event.error.userMessage ?? null,
        },
        skipReason: null,
        reusedFromRunId: null,
      };
    case 'vertex-cancelled':
      return {
        ...base,
        status: VertexResultStatusENUM.CANCELLED,
        startedAt: null,
        finishedAt: ts,
        inputSummary: null,
        outputSummary: null,
        error: null,
        skipReason: null,
        reusedFromRunId: null,
      };
    case 'vertex-skipped': {
      // spec §3.4: 'reused-from-prior-run' → CACHED; everything else → SKIPPED.
      // 'conditional-branch-not-taken' is wire-only today (no spec impact);
      // map it to SKIPPED so we still have a row for the canvas to render.
      const skipReason = event.reason;
      const isReused = event.reason === 'reused-from-prior-run';
      const persistedSkipReason: VertexSkipReason | null = skipReason === 'upstream-failed' || skipReason === 'upstream-cancelled' || skipReason === 'reused-from-prior-run' ? skipReason : null;
      return {
        ...base,
        status: isReused ? VertexResultStatusENUM.CACHED : VertexResultStatusENUM.SKIPPED,
        startedAt: null,
        finishedAt: ts,
        inputSummary: null,
        outputSummary: null,
        error: null,
        skipReason: persistedSkipReason,
        reusedFromRunId: event.reusedFromRunId ?? null,
      };
    }
    default:
      return null;
  }
}

/**
 * Optional usage payload passed to `upsertWithCost`. When present the SQL
 * writes token counts / costMicros / usageEventId and accumulates onto the
 * parent FlowRun's `totalCostMicros` in the same transaction.
 */
export interface UsageResultInput {
  costMicros: bigint;
  usageEventId: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  // null for a multi-record (multi-model) vertex — there is no single
  // representative model; the per-model line items live in token-svc.
  modelSlug: string | null;
  providerSlug: string | null;
  // SEC-B-01 (security review, Flux B Task 21): billing source of this
  // record — 'KF_TIER' or 'BYO' (ProviderSourceENUM's string values, kept
  // as plain string here to match the entity column). Null for the same
  // multi-record-ambiguity reason as modelSlug/providerSlug above, and for
  // legacy rows written before this field existed. Read-side masking
  // (FlowRunVertexResultService.toDTO) treats null as unmasked/BYO —
  // acceptable pre-launch (test data, DB resettable).
  providerSource: string | null;
  // Served-tier identity (ROULETTE-2B 8c) — persisted so cron/belt reject bodies
  // replay KF_TIER usage faithfully. Null for BYO / non-tier-routed / multi-record.
  tierKey: string | null;
  tierVersion: string | null;
  usageOccurredAt: Date | null;
  /**
   * How many individual LLM usage records this payload folds together — 1 for a
   * single-record vertex, N for a multi-record one (e.g. RAG's embed + chat).
   * Accumulated onto the row alongside the tokens, so the billing-retry paths
   * can tell an aggregate from a per-record row EXPLICITLY rather than
   * inferring it from a null modelSlug (ROULETTE-2B-FU(e)).
   */
  recordCount: number;
  /** How many of them have a price that is not known, so that `costMicros` is not the whole cost. */
  unpricedCallCount: number;
  /**
   * What `appliedEventSeqs` counts the event by. The same for an event that is in the
   * stream twice, unlike `eventSeq`, which is the order. Left out: `eventSeq`.
   */
  billingSeq?: string;
}

/**
 * LRU-ish cache of (flowRunId → { componentId-by-vertexId, organizationId }).
 * Bounded to 1000 entries per spec §3.4. The map preserves insertion order in
 * V8, so we use that for FIFO eviction (good enough — the consumer's hot path
 * is "many events for the same run", which keeps the run hot at the head).
 */
export class FlowRunSnapshotCache implements FlowRunSnapshotLookup {
  private readonly cache = new Map<string, { componentByVertex: Map<string, { componentId: string; componentVersion: number }>; vertexIds: Set<string>; organizationId: string; flowId: string }>();

  constructor(
    private readonly runs: Repository<FlowRun>,
    private readonly capacity = 1000,
  ) {}

  async getComponent(flowRunId: string, vertexId: string): Promise<{ componentId: string; componentVersion: number } | null> {
    const entry = await this.loadRun(flowRunId);
    if (!entry) return null;
    return entry.componentByVertex.get(vertexId) ?? null;
  }

  async getOrganizationId(flowRunId: string): Promise<string | null> {
    const entry = await this.loadRun(flowRunId);
    return entry?.organizationId ?? null;
  }

  async getFlowId(flowRunId: string): Promise<string | null> {
    const entry = await this.loadRun(flowRunId);
    return entry?.flowId ?? null;
  }

  /**
   * Snapshot vertex-id membership check (svc-flows-runs-2). Returns:
   *  - `true`  → the vertexId is present in the run's flowSnapshot.nodes
   *  - `false` → the run exists but the vertexId is NOT in its snapshot (forgery)
   *  - `null`  → the run is unknown, OR the run has no usable snapshot node set
   *             (caller treats `null` as "cannot validate — allow", since the
   *             runner is the trust boundary for token holders and an empty
   *             snapshot must not hard-fail legitimate writes).
   */
  async isKnownVertex(flowRunId: string, vertexId: string): Promise<boolean | null> {
    const entry = await this.loadRun(flowRunId);
    if (!entry) return null;
    if (entry.vertexIds.size === 0) return null;
    return entry.vertexIds.has(vertexId);
  }

  private async loadRun(flowRunId: string): Promise<{ componentByVertex: Map<string, { componentId: string; componentVersion: number }>; vertexIds: Set<string>; organizationId: string; flowId: string } | null> {
    const cached = this.cache.get(flowRunId);
    if (cached) return cached;

    // Genuinely cross-org by design: the consumer reads RunEvents from a
    // Redis stream that spans every tenant, and the event payload does NOT
    // carry organizationId — the whole point of this lookup is to resolve it
    // from the FlowRun row so we can derive a per-tenant FlowRunVertexResult.
    // The dev-only installMissingOrgFilterGuard otherwise throws on this PK
    // lookup; the @cross-org marker opts out. The structural fix would be to
    // include organizationId in the runner's RunEvent payload so this DB
    // lookup goes away entirely.
    const run = await this.runs
      .createQueryBuilder('r')
      .comment('@cross-org: runEventsConsumer resolves orgId from FlowRun row; payload lacks orgId.')
      .select(['r.flowRunId', 'r.organizationId', 'r.flowId', 'r.flowSnapshot'])
      .where('r.flowRunId = :flowRunId', { flowRunId })
      .getOne();
    if (!run) return null;

    const componentByVertex = new Map<string, { componentId: string; componentVersion: number }>();
    // Full node-id set (every node, not just component-bearing ones) so the
    // internal-write vertexId-forgery guard (svc-flows-runs-2) can validate
    // against the complete snapshot.
    const vertexIds = new Set<string>();
    if (run.flowSnapshot && Array.isArray(run.flowSnapshot.nodes)) {
      for (const node of run.flowSnapshot.nodes) {
        if (typeof node.id === 'string') vertexIds.add(node.id);
        const data = node.data as { componentId?: unknown; componentVersion?: unknown } | undefined;
        if (data && typeof data.componentId === 'string') {
          const componentVersion = typeof data.componentVersion === 'number' ? data.componentVersion : 1;
          componentByVertex.set(node.id, { componentId: data.componentId, componentVersion });
        }
      }
    }
    const entry = { componentByVertex, vertexIds, organizationId: run.organizationId, flowId: run.flowId };

    if (this.cache.size >= this.capacity) {
      // Evict the oldest entry (insertion-ordered Map)
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(flowRunId, entry);
    return entry;
  }
}

/**
 * NULL-safe existing-row lookup used by `upsertPayload` (both the initial
 * SELECT and the unique-violation retry SELECT).
 *
 * Keyed on `loopIterationPath`, NOT `iterationIndex` (R2). `iterationIndex`
 * carries only the INNERMOST loop's index, so under nested loops the same
 * (flowRunId, vertexId, iterationIndex) triple recurs on every outer iteration
 * and this lookup matched a sibling iteration's row — silently overwriting it.
 * The path is injective for arbitrary nesting depth. `iterationIndex` is still
 * stored and served; it is a display value, not part of the key.
 *
 * Non-loop vertices key `loopIterationPath = NULL` — both here and in the
 * run-events consumer's rows. A plain `"loopIterationPath" = $3` NEVER matches a
 * NULL row (`NULL = NULL` is NULL, not true), so the explicit
 * `($3::text IS NULL AND "loopIterationPath" IS NULL)` branch mirrors the
 * consumer's own predicate (upsertWithCost) — a null param matches the null row
 * and a path param still matches that exact loop iteration. Without it the
 * lookup would miss the consumer-created row and INSERT a duplicate BUILDING
 * stub the consumer could never merge.
 *
 * Raw SQL (not QueryBuilder) because TypeORM binds a null named param awkwardly.
 * The `@cross-org` marker is kept for convention: orgId is derived from the
 * FlowRun row, never the caller. (`flow_run_vertex_results` is org-scoped but is
 * intentionally NOT in the MissingOrgFilter guard's table list, so the marker is
 * documentary here rather than guard-required.)
 *
 * The ORDER BY is the SAME tie-break VERTEX_PAYLOAD_READ_ROW_SQL uses, and must
 * stay that way. This table has no unique constraint on (flowRunId, vertexId,
 * loopIterationPath) — it is RANGE-partitioned on createdAt — so the residual
 * duplicates documented on the INSERT branch of `upsertPayload` really do occur.
 * With a bare `LIMIT 1` the write path picked a NONDETERMINISTIC row among them:
 * a payload POST carrying outputPayload could land on the consumer's
 * payload-less row while an earlier POST's inputPayload sat on the stub, and
 * `findPayload` — which returns exactly ONE row, preferring the payload-bearing
 * one — would then report that inputPayload as null. Writer and reader must
 * agree on which duplicate is authoritative.
 *
 * Exported so the int-spec exercises the exact SQL the service runs.
 * Positional params: $1 = flowRunId, $2 = vertexId, $3 = loopIterationPath (nullable).
 */
export const VERTEX_PAYLOAD_ROW_LOOKUP_SQL = `SELECT "flowRunVertexResultId"
     FROM "flow_run_vertex_results"
     /* @cross-org: vertexPayloads internal endpoint resolves orgId from FlowRun row. */
     WHERE "flowRunId" = $1 AND "vertexId" = $2
       AND ("loopIterationPath" = $3 OR ($3::text IS NULL AND "loopIterationPath" IS NULL))
     ORDER BY ("inputPayload" IS NOT NULL OR "outputPayload" IS NOT NULL) DESC, "eventSeq" DESC
     LIMIT 1`;

/**
 * Row lookup used by `findPayload` (the org-scoped READ path, VERTEXFIX Task 6).
 * Scoped by organizationId directly in the WHERE (this endpoint is genuinely
 * org-scoped, unlike the internal upsert path, so the predicate is load-bearing
 * here, not documentary) and selecting the payload columns in one round trip
 * since there is no follow-up INSERT/UPDATE.
 *
 * TWO addressing modes, because the reader and the writers know different things:
 *
 *  - `loopIterationPath` supplied ($4) → address the exact row the writers keyed
 *    (R2). This is the only mode that can reach one specific iteration of a
 *    NESTED loop, where several rows share an `iterationIndex`.
 *  - `loopIterationPath` absent → fall back to the pre-R2 NULL-safe
 *    `iterationIndex` predicate ($5). Clients that only have the display index
 *    (every client today — `FlowRunVertexResultDTO` does not carry the path) keep
 *    working unchanged; under nested loops they get whichever of the iteration's
 *    rows the ORDER BY ranks first, which is what they got before R2 as well.
 *
 * A plain `= $n` never matches a NULL row (`NULL = NULL` is NULL, not true), so
 * the fallback keeps its explicit `($5::integer IS NULL AND "iterationIndex" IS
 * NULL)` branch for non-loop vertices.
 *
 * Raw SQL (not QueryBuilder) for the same reason as VERTEX_PAYLOAD_ROW_LOOKUP_SQL:
 * TypeORM binds a null named param awkwardly in QueryBuilder `.andWhere()`.
 *
 * An explicit `iterationIndex = 0` request against a vertex that only has a
 * NULL-keyed row intentionally returns NO rows (strict back-compat semantics —
 * 0 now unambiguously means loop-iteration-0; see the controller's JSDoc).
 *
 * `flow_run_vertex_results` is PARTITION BY RANGE ("createdAt") with no unique
 * constraint on (flowRunId, vertexId, loopIterationPath) — only a plain btree
 * index — so a genuine write race between the run-events consumer and the
 * payload HTTP path (both SELECT-miss, both INSERT) can leave duplicate
 * NULL-keyed rows for the same vertex. The ORDER BY below makes this query
 * robust to that residual duplication: a row carrying payload data always
 * outranks a payload-less duplicate, and within a payload tier the row with
 * the higher eventSeq (more recently updated) wins.
 *
 * VERTEX_PAYLOAD_ROW_LOOKUP_SQL (the write path) carries this exact ORDER BY —
 * keep the two in lockstep, or a payload write and the read that follows it can
 * disagree about which duplicate is authoritative.
 *
 * Positional params: $1 = flowRunId, $2 = vertexId, $3 = organizationId,
 * $4 = loopIterationPath (nullable), $5 = iterationIndex (nullable).
 */
/**
 * SVC-BUG-032 / SVC-BUG-039 — the REAL arbiter for the (flowRunId, vertexId,
 * loopIterationPath) upsert key.
 *
 * Both writers (the run-events consumer's `upsertWithCost` and the internal
 * payload endpoint's `upsertPayload`) previously did SELECT-then-INSERT with no
 * mutual exclusion on a row that does not exist yet. `SELECT … FOR UPDATE` locks
 * only rows that ALREADY exist and takes no gap lock under READ COMMITTED, so on
 * the FIRST delivery for a triple both writers saw zero rows, both INSERTed, and
 * both ran `flow_runs.totalCostMicros += cost` — duplicate vertex-result rows
 * (each with its own single-element `appliedEventSeqs`, defeating the per-row
 * idempotency guard) and a DOUBLE-COUNTED run cost. The concrete production
 * trigger WAS `runEventsConsumer.reaperSweep`, which reprocessed idle pending
 * stream entries without XCLAIM so two pods could sweep the same entry
 * concurrently. That sweep now claims each entry before touching it, closing
 * the trigger — but the lock stays, because it is the arbiter for the OTHER
 * writer pair too (a reaper reprocess racing `upsertPayload` from the internal
 * payload endpoint, which no consumer-group claim can serialize).
 *
 * Why a lock and not a unique index + ON CONFLICT: `flow_run_vertex_results` is
 * `PARTITION BY RANGE ("createdAt")`, and Postgres requires every partitioning
 * column to be part of any unique constraint on a partitioned table. A unique
 * index would therefore have to be (flowRunId, vertexId, loopIterationPath,
 * createdAt) — which permits exactly the duplicates we are trying to prevent
 * (two inserts, two different `now()` values, no conflict) and gives ON CONFLICT
 * an arbiter that can never fire. A NULL `loopIterationPath` (every non-loop
 * vertex) would also be DISTINCT under standard unique semantics. So the only
 * real options were an advisory lock or a separate non-partitioned claim table;
 * the lock needs no schema, no dual-write, and no retention story.
 *
 * `pg_advisory_xact_lock` is TRANSACTION-scoped: it releases on commit/rollback
 * and is safe under PgBouncer transaction pooling (a session-scoped
 * `pg_advisory_lock` would not be). Both writers take it as the FIRST statement
 * of their transaction, before any row lock, so the lock order is identical on
 * both paths and cannot deadlock against the row locks that follow.
 *
 * Hash collisions between two distinct keys are possible (any 64-bit hash) and
 * are harmless: they only over-serialize two unrelated vertex rows.
 */
export const VERTEX_ROW_ADVISORY_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0::bigint))`;

/**
 * The advisory-lock key text for one upsert key. The `\u001F` (Unit Separator)
 * separator cannot occur in a uuid, a vertex id, or a dot-separated loop path, so
 * distinct keys cannot alias each other by concatenation (a NULL path and an
 * empty-string path
 * still map to the same key, which is correct — both mean "not a loop iteration"
 * and must serialize together).
 */
export function vertexRowLockKey(flowRunId: string, vertexId: string, loopIterationPath: string | null): string {
  // SVC-BUG-NUL: the separator MUST be an escape, never a literal control byte.
  // This value is passed as a query PARAMETER to pg_advisory_xact_lock, and
  // Postgres rejects 0x00 in text params ('invalid byte sequence for encoding
  // "UTF8": 0x00'), so a literal NUL made every upsertWithCost throw.
  return `frvr\u001F${flowRunId}\u001F${vertexId}\u001F${loopIterationPath ?? ''}`;
}

/**
 * BUG-QA-5: transaction-scoped `lock_timeout` + `statement_timeout` for BOTH
 * writers of a vertex-result row.
 *
 * `pg_advisory_xact_lock` BLOCKS FOREVER by default, and so does every statement
 * behind it. The two writers contend on the same key — svc's run-events consumer
 * (`upsertWithCost`) and the runner's payload POST (`upsertPayload`) — so
 * whichever one is slow pins the other for as long as it runs. In production
 * that produced an ~80s stall per entry in the consumer, which is STRICTLY
 * SERIAL: every later event for every later run queued behind it, vertex rows
 * kept the payload path's placeholder status, and the run inspector told the
 * user "the worker may have been interrupted" for a run that had already
 * succeeded.
 *
 * Bounding both writers is deliberate. Bounding only the consumer would leave
 * the payload transaction free to hold the advisory lock past the consumer's own
 * budget, so the consumer would just fail on a timeout it could not have
 * survived — trading a stall for a guaranteed retry loop. With both bounded, the
 * loser fails fast, releases the lock, and the winner proceeds.
 *
 * On expiry Postgres aborts the transaction (SQLSTATE 55P03 `lock_not_available`
 * / 57014 `query_canceled`). Neither path swallows it:
 *  - consumer: the error propagates to `RunEventsConsumerService.processEntry`,
 *    which logs and leaves the entry UN-ACKed, so the reaper redelivers it.
 *  - payload POST: the internal endpoint 5xxs and the runner re-posts.
 * Failing loudly is the point — a silent stall is what made this invisible.
 *
 * `statement_timeout` is the outer bound and must exceed `lock_timeout`, or the
 * statement dies before the lock wait can report the more specific error.
 *
 * Override per deployment with `VERTEX_UPSERT_LOCK_TIMEOUT_MS` /
 * `VERTEX_UPSERT_STATEMENT_TIMEOUT_MS`. `requirePosIntEnv` refuses to boot on a
 * malformed value rather than silently restoring the unbounded wait.
 */
export const VERTEX_UPSERT_LOCK_TIMEOUT_MS = requirePosIntEnv('VERTEX_UPSERT_LOCK_TIMEOUT_MS', process.env.VERTEX_UPSERT_LOCK_TIMEOUT_MS, 5_000);
export const VERTEX_UPSERT_STATEMENT_TIMEOUT_MS = requirePosIntEnv('VERTEX_UPSERT_STATEMENT_TIMEOUT_MS', process.env.VERTEX_UPSERT_STATEMENT_TIMEOUT_MS, 15_000);

/**
 * `set_config(..., is_local => true)` rather than `SET LOCAL`: it is
 * transaction-scoped in exactly the same way (reverted on COMMIT/ROLLBACK, safe
 * under PgBouncer transaction pooling) but accepts BIND PARAMETERS, which `SET
 * LOCAL` does not — so the durations never reach the server as interpolated SQL.
 * Both settings ride one round-trip.
 */
export const VERTEX_UPSERT_TIMEOUTS_SQL = `SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)`;

/**
 * Must be the FIRST statement of either writer's transaction — ahead of the
 * advisory lock, which is the wait being bounded.
 */
export async function applyVertexUpsertTimeouts(mgr: { query(sql: string, params?: unknown[]): Promise<unknown> }): Promise<void> {
  await mgr.query(VERTEX_UPSERT_TIMEOUTS_SQL, [`${VERTEX_UPSERT_LOCK_TIMEOUT_MS}ms`, `${VERTEX_UPSERT_STATEMENT_TIMEOUT_MS}ms`]);
}

/**
 * BUG-QA-5 — the stub sentinel written by `upsertPayload` when the runner's
 * payload POST lands before the run-events consumer has processed a single
 * lifecycle event for the vertex.
 *
 * Such a row is NOT an observation of the vertex's state. The payload path knows
 * only (flowRunId, vertexId, payloads); it has no component id, no timings, and
 * no status, so it fabricates `BUILDING` purely to satisfy the NOT NULL enum
 * column. The run inspector read that at face value and told the user the worker
 * had been interrupted — for runs that had already SUCCEEDED.
 *
 * The honest fix is a distinct status value, which needs a Postgres `ALTER TYPE`
 * migration and is therefore out of this change's scope. Instead the two fields
 * the payload path CANNOT know are pinned to sentinels and read back as a
 * derived flag, so the contract is explicit rather than incidental:
 *
 *  - `componentId = ''` — resolved only from the frozen flow snapshot, which the
 *    consumer reads and this path does not.
 *  - `eventSeq = '0'`   — a real seq is `redisMs * 1e5 + entrySeq`
 *    (`parseEventSeqFromStreamId`), i.e. ~1.7e17 for any actual stream entry.
 *    Zero is unreachable for a consumer-written row.
 *
 * Do NOT "clean up" either value, and do not reuse them for anything else: the
 * UPDATE branch of `upsertWithCost` clears both the moment the consumer catches
 * up (`componentId = COALESCE(NULLIF($7,''), …)`, `eventSeq = GREATEST(…)`),
 * which is what makes the flag self-healing.
 */
export const PENDING_EVENT_SYNC_COMPONENT_ID = '';
export const PENDING_EVENT_SYNC_EVENT_SEQ = '0';

/**
 * True when a row is the payload-path stub described above — "the events for
 * this vertex have not been persisted yet", NOT "this vertex is running".
 *
 * BOTH sentinels are required, deliberately. A consumer-written row whose
 * snapshot lookup yielded no componentId still carries a real `eventSeq`, so
 * requiring the pair keeps that row unflagged; and since the consumer's UPDATE
 * writes both fields in one statement, a genuine stub can never satisfy one
 * without the other. The conjunction therefore has no false positives and no
 * false negatives in either writer's output.
 */
export function isPendingEventSyncRow(row: Pick<FlowRunVertexResult, 'componentId' | 'eventSeq'>): boolean {
  return row.componentId === PENDING_EVENT_SYNC_COMPONENT_ID && String(row.eventSeq) === PENDING_EVENT_SYNC_EVENT_SEQ;
}

export const VERTEX_PAYLOAD_READ_ROW_SQL = `SELECT "flowRunVertexResultId", "componentId", "inputPayload", "outputPayload", "payloadPurgedAt"
     FROM "flow_run_vertex_results"
     WHERE "flowRunId" = $1 AND "vertexId" = $2 AND "organizationId" = $3
       AND (
         ($4::text IS NOT NULL AND "loopIterationPath" = $4)
         OR ($4::text IS NULL AND ("iterationIndex" = $5 OR ($5::integer IS NULL AND "iterationIndex" IS NULL)))
       )
     ORDER BY ("inputPayload" IS NOT NULL OR "outputPayload" IS NOT NULL) DESC, "eventSeq" DESC
     LIMIT 1`;

@Injectable()
export class FlowRunVertexResultService {
  private readonly logger = new Logger(FlowRunVertexResultService.name);
  private readonly snapshotCache: FlowRunSnapshotCache;

  constructor(
    @InjectRepository(FlowRunVertexResult)
    private readonly repo: Repository<FlowRunVertexResult>,
    @InjectRepository(FlowRunVertexResult, 'read')
    private readonly readRepo: Repository<FlowRunVertexResult>,
    @InjectRepository(FlowRun)
    private readonly runs: Repository<FlowRun>,
    @InjectRepository(FlowRun, 'read')
    private readonly readRuns: Repository<FlowRun>,
    @InjectDataSource()
    private readonly dataSource: DataSource,
    private readonly events: KFEventEmitterV2,
  ) {
    this.snapshotCache = new FlowRunSnapshotCache(this.runs);
  }

  /** Exposed so the consumer service shares the same cache instance. */
  getSnapshotCache(): FlowRunSnapshotCache {
    return this.snapshotCache;
  }

  /**
   * Idempotent upsert keyed on (flowRunId, vertexId, loopIterationPath). The
   * eventSeq guard defends against out-of-order delivery — a regression-update
   * is silently dropped (its eventSeq is older than the row's persisted eventSeq).
   *
   * Delegates to upsertWithCost (without a usage payload). The previous bespoke
   * `INSERT … ON CONFLICT ("flowRunId","vertexId","loopIterationPath")` was broken
   * two ways: (1) there is NO unique index on that triple — only a plain btree
   * `idx_flow_run_vertex_result_run_vertex_path` — so ON CONFLICT could not infer
   * an arbiter and would error at runtime; (2) even with a unique index, a NULL
   * loopIterationPath (every non-loop vertex) is DISTINCT under standard unique
   * semantics, so the conflict would never fire and each event would duplicate a
   * row. upsertWithCost's SELECT…FOR UPDATE → branch path keys non-loop rows with
   * the explicit `($n::text IS NULL AND "loopIterationPath" IS NULL)` predicate,
   * which matches correctly WHEN a row already exists — the FOR UPDATE lock only
   * serializes against a row it can find.
   *
   * SVC-BUG-032: convergence with the other writer (upsertPayload's internal HTTP
   * path) used to be best-effort for exactly that reason. Both paths now take
   * {@link VERTEX_ROW_ADVISORY_LOCK_SQL} on {@link vertexRowLockKey} as the first
   * statement of their transaction, which serializes the not-yet-existing-row
   * case the FOR UPDATE cannot cover — so the double-INSERT (and the double
   * `totalCostMicros` rollup it caused) can no longer happen. The read-side
   * backstops remain for rows written before this landed:
   * VERTEX_PAYLOAD_READ_ROW_SQL orders payload-bearing rows first, web dedupes
   * client-side, and migration 1780320000000 heals existing duplicates. Mirrors
   * spec §3.5.
   */
  async upsert(input: VertexResultUpsertInput): Promise<void> {
    await this.upsertWithCost(input);
  }

  /**
   * Transactional upsert that additionally writes token/cost columns and
   * rolls up onto `flow_runs.totalCostMicros` in the same transaction.
   *
   * appliedEventSeqs guards against double-counting the same event (its billingSeq):
   * - Step 0: pg_advisory_xact_lock on the upsert key (SVC-BUG-032) — the only
   *   thing that serializes two writers when the row does NOT exist yet. See
   *   {@link VERTEX_ROW_ADVISORY_LOCK_SQL} for why a unique index can't do this
   *   on a partitioned table.
   * - Step 1: a SELECT … FOR UPDATE pre-flight check determines whether
   *   this eventSeq was already applied. The FOR UPDATE lock serializes
   *   concurrent consumers (e.g., Redis stream redelivery racing against the
   *   reaper sweep) on the same vertex row, preventing the JS-level
   *   seqAlreadyApplied from becoming stale before the step-3 rollup.
   * - Step 2: SELECT FOR UPDATE checks existence; then INSERT or UPDATE
   *   depending on whether the row exists. The SQL-level CASE expressions
   *   re-check the appliedEventSeqs array so token/cost accumulation is
   *   idempotent even under concurrent redelivery.
   * - Step 3: UPDATE flow_runs only when there is a cost, or a call whose cost is
   *   not known (`unpricedCallCount`), AND the pre-flight
   *   confirmed the seq was NOT yet applied (seqAlreadyApplied=false).
   *
   * SVC-BUG-038: the per-row token/seq bookkeeping is gated on USAGE BEING
   * PRESENT ($34), never on costMicros > 0. `costMicros = 0` means the svc
   * pricing cache had no row for the model (a BYO/uncatalogued model), which
   * says nothing about whether tokens were spent — gating on it meant a second
   * distinct-seq zero-cost usage on the same vertex (agent multi-call, loop
   * iteration) skipped token accumulation entirely, and appliedEventSeqs never
   * tracked those seqs so the row had no idempotency guard at all.
   *
   * Spec: meta/docs/superpowers/specs/2026-05-21-agent-runtime-cache-tokens-and-post-run-cost-design.md §6.4-6.6
   */
  async upsertWithCost(input: VertexResultUpsertInput & { usage?: UsageResultInput }): Promise<void> {
    const usage = input.usage;
    const costMicros = usage?.costMicros ?? 0n;
    const unpricedCallCount = usage?.unpricedCallCount ?? 0;
    const appliedSeqText = usage?.billingSeq ?? input.eventSeq; // text — cast to ::bigint at every SQL site

    // Capture values needed for post-commit emission. We thread them out via
    // the transaction's return type so TypeScript's flow analysis tracks the
    // assignment — `let` mutated inside an async callback narrows to `never`
    // at the outer read site under strict settings.
    const txOut = await this.dataSource.transaction(async (mgr): Promise<{ costDelta: bigint | null; newTotalMicros: string | null }> => {
      let costDelta: bigint | null = null;
      let newTotalMicros: string | null = null;

      // Step -1 (BUG-QA-5): bound every wait in this transaction before taking
      // any lock. Without it the advisory lock below blocks forever and stalls
      // the strictly-serial consumer behind it.
      await applyVertexUpsertTimeouts(mgr);

      // Step 0 (SVC-BUG-032): serialize every writer of this upsert key BEFORE
      // the existence check. `FOR UPDATE` below cannot lock a row that does not
      // exist yet, so without this two concurrent first-deliveries both missed,
      // both INSERTed, and both rolled up the cost. Must be the first LOCKING
      // statement in the transaction so both writers acquire locks in the same
      // order.
      await mgr.query(VERTEX_ROW_ADVISORY_LOCK_SQL, [vertexRowLockKey(input.flowRunId, input.vertexId, input.loopIterationPath)]);

      // Step 1: Always SELECT FOR UPDATE — checks row existence AND whether
      // this eventSeq was already applied in a single round-trip.
      // The row-level lock prevents concurrent consumer pods (Redis pending
      // reaper + main consumer) from both reading seqApplied=false and
      // double-counting flow_runs.totalCostMicros.
      const existingRows: Array<{ flowRunVertexResultId: string; seqApplied: boolean }> = await mgr.query(
        `SELECT "flowRunVertexResultId",
                ($1::bigint = ANY("appliedEventSeqs")) AS "seqApplied"
         FROM "flow_run_vertex_results"
         WHERE "flowRunId" = $2 AND "vertexId" = $3
           AND ("loopIterationPath" = $4 OR ($4::text IS NULL AND "loopIterationPath" IS NULL))
         FOR UPDATE`,
        [appliedSeqText, input.flowRunId, input.vertexId, input.loopIterationPath],
      );
      const rowExists = existingRows.length > 0;
      const seqAlreadyApplied = rowExists && existingRows[0].seqApplied === true;

      // Step 2: INSERT when no row exists, UPDATE when it does.
      // The param array ($1-$35) is identical for both branches; the UPDATE
      // branch appends $36 = the existing row's PK for its WHERE clause, and $37, $38.
      // Partitioned tables cannot have a unique constraint on (flowRunId,
      // vertexId, loopIterationPath) without the partition key createdAt, so
      // ON CONFLICT is not usable here — explicit SELECT→branch replaces it.
      // durationMs is a STORED generated column (P4): Postgres derives it from
      // (finishedAt - startedAt), so it is NOT a param and is never written here.
      const upsertParams: unknown[] = [
        input.organizationId,
        input.flowRunId,
        input.vertexId,
        input.loopVertexId,
        input.iterationIndex,
        input.iterationTotal,
        input.componentId,
        input.vendor,
        input.status,
        input.startedAt,
        input.finishedAt,
        input.inputSummary ? JSON.stringify(input.inputSummary) : null,
        input.outputSummary ? JSON.stringify(input.outputSummary) : null,
        input.error ? JSON.stringify(input.error) : null,
        input.skipReason,
        input.reusedFromRunId,
        input.eventSeq,
        // usage columns — default to 0 / null when usage is absent
        usage ? usage.inputTokens : 0,
        usage ? usage.outputTokens : 0,
        usage ? usage.cacheCreationTokens : 0,
        usage ? usage.cacheReadTokens : 0,
        costMicros.toString(),
        usage?.usageEventId ?? null,
        usage?.modelSlug ?? null,
        usage?.providerSlug ?? null,
        usage?.usageOccurredAt ?? null,
        // $27: what appliedEventSeqs counts the event by, see UsageResultInput.billingSeq
        // (kept separate from $17 to avoid Postgres bigint/text inference conflict)
        appliedSeqText,
        // $28: componentVersion from the frozen flow snapshot
        input.componentVersion,
        // $29: SEC-B-01 masking signal — appended at the END so every
        // existing $1-$28 reference above is untouched.
        usage?.providerSource ?? null,
        // $30/$31: served-tier identity (ROULETTE-2B 8c), appended at the END so the
        // existing $1-$29 references are untouched. NOTE: the UPDATE branch's WHERE
        // flowRunVertexResultId param therefore shifts from $30 to $32.
        usage?.tierKey ?? null,
        usage?.tierVersion ?? null,
        // $32: how many usage records this event folded together (ROULETTE-2B-FU(e)).
        // Accumulated in lockstep with appliedEventSeqs below, so the retry paths
        // can compare the two and know whether the row is per-record replayable.
        usage?.recordCount ?? 0,
        // $33: the upsert-key discriminator (R2), appended at the END so every
        // existing $1-$32 reference is untouched. NOTE: the UPDATE branch's WHERE
        // flowRunVertexResultId param therefore shifts from $33 to $35.
        input.loopIterationPath,
        // $34 (SVC-BUG-038): "this event carried usage", the gate for every
        // token column, `appliedEventSeqs` and `recordCount`. Deliberately NOT
        // `costMicros > 0` — a zero cost only means the svc pricing cache had no
        // row for the model, while the tokens were spent all the same. Appended
        // at the END so the existing $1-$33 references are untouched.
        usage !== undefined,
        // $35: calls without a known price, counted like the records
        unpricedCallCount,
      ];

      if (!rowExists) {
        await mgr.query(
          `
          -- flowRunVertexResultId (PK) is INTENTIONALLY OMITTED so the entity's
          -- DB-side DEFAULT uuidv7() fires (@PrimaryUuidV7Column). This table is
          -- RANGE-partitioned on createdAt and extremely high-insert, so its PK
          -- contract mandates time-ordered uuidv7() ids for btree right-edge
          -- locality (no random page splits) — see flowRunVertexResult.entity.ts,
          -- which forbids diverging to gen_random_uuid()/uuidv4 "as it previously
          -- did." Supplying gen_random_uuid() here (random v4) overrode that
          -- default and reintroduced exactly that fragmentation; the ON CONFLICT
          -- key is the (flowRunId, vertexId, loopIterationPath) triple, never the
          -- surrogate PK, so defaulting the id is safe. (2026-08-07-flowrunverte-1-1)
          INSERT INTO "flow_run_vertex_results" (
            "organizationId", "flowRunId", "vertexId", "loopVertexId", "iterationIndex", "iterationTotal",
            "componentId", "vendor",
            "status", "startedAt", "finishedAt",
            "inputSummary", "outputSummary", "error",
            "skipReason", "reusedFromRunId", "eventSeq",
            "inputTokens", "outputTokens", "cacheCreationTokens", "cacheReadTokens",
            "costMicros", "usageEventId", "modelSlug", "providerSlug", "usageOccurredAt",
            "appliedEventSeqs",
            "componentVersion",
            "providerSource", "tierKey", "tierVersion",
            "recordCount",
            "loopIterationPath",
            "unpricedCallCount"
          ) VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8,
            $9, $10, $11,
            $12, $13, $14,
            $15, $16, $17,
            $18, $19, $20, $21,
            $22, $23, $24, $25, $26,
            -- SVC-BUG-038: gate on "usage present" ($34), not on cost. A
            -- pricing-cache miss (BYO / uncatalogued model) yields costMicros=0
            -- for real token spend; leaving appliedEventSeqs empty for those rows
            -- left them with NO idempotency guard and made every later usage on
            -- the same vertex skip token accumulation on the UPDATE branch.
            CASE WHEN $34::boolean THEN ARRAY[$27::bigint]::bigint[] ELSE ARRAY[]::bigint[] END,
            $28,
            $29, $30, $31,
            -- Same gate as appliedEventSeqs above: a seq that did not contribute
            -- tokens did not contribute records either, so the two never diverge.
            CASE WHEN $34::boolean THEN $32::integer ELSE 0 END,
            $33,
            $35::integer
          )
          `,
          upsertParams,
        );
      } else {
        await mgr.query(
          `
          UPDATE "flow_run_vertex_results" SET
            -- svc-18-F5: guard status write against out-of-order cost-bearing events.
            -- When costMicros > 0 causes a later cost event to match an older eventSeq,
            -- we must NOT regress the already-advanced status; only advance it when the
            -- incoming eventSeq is >= the stored one (the normal, in-order path).
            "status"          = CASE
              WHEN $17::bigint >= "eventSeq" THEN $9
              ELSE "status"
            END,
            -- An auto-retry runs the step again in the same row, and an event says
            -- everything about the attempt it is of: what the attempt before left (its
            -- start, its end, its error) goes with it. Only the end of an attempt keeps
            -- the start. An event that comes too late (it is here for its usage) changes
            -- none of it. (svc-054-01)
            "startedAt"       = CASE
              WHEN $17::bigint < "eventSeq" THEN "startedAt"
              WHEN $37::boolean THEN $10
              ELSE COALESCE("startedAt", $10)
            END,
            "finishedAt"      = CASE WHEN $17::bigint < "eventSeq" THEN "finishedAt" ELSE $11 END,
            "inputSummary"    = COALESCE($12, "inputSummary"),
            -- The event of a reused step does not repeat the summary.
            "outputSummary"   = CASE WHEN $17::bigint < "eventSeq" OR $38::boolean THEN COALESCE($13, "outputSummary") ELSE $13 END,
            "error"           = CASE WHEN $17::bigint < "eventSeq" THEN "error" ELSE $14 END,
            "skipReason"      = CASE WHEN $17::bigint < "eventSeq" THEN "skipReason" ELSE $15 END,
            "reusedFromRunId" = CASE WHEN $17::bigint < "eventSeq" THEN "reusedFromRunId" ELSE $16 END,
            "eventSeq"        = GREATEST("eventSeq", $17::bigint),
            "vendor"          = COALESCE($8, "vendor"),
            "componentId"     = COALESCE(NULLIF($7, ''), "componentId"),
            "loopVertexId"    = COALESCE($4, "loopVertexId"),
            -- iterationIndex is the DISPLAY value, not the key (R2), so an
            -- existing row keyed by loopIterationPath may not have it yet — the
            -- payload-write path inserts a stub before the first event arrives.
            -- First non-null wins, mirroring startedAt.
            "iterationIndex"  = COALESCE("iterationIndex", $5),
            "iterationTotal"  = COALESCE($6, "iterationTotal"),
            "updatedAt"       = NOW(),
            "inputTokens"     = CASE
              WHEN $34::boolean AND NOT ($27::bigint = ANY("appliedEventSeqs"))
              THEN "inputTokens" + $18::bigint
              ELSE "inputTokens"
            END,
            "outputTokens"    = CASE
              WHEN $34::boolean AND NOT ($27::bigint = ANY("appliedEventSeqs"))
              THEN "outputTokens" + $19::bigint
              ELSE "outputTokens"
            END,
            "cacheCreationTokens" = CASE
              WHEN $34::boolean AND NOT ($27::bigint = ANY("appliedEventSeqs"))
              THEN "cacheCreationTokens" + $20::bigint
              ELSE "cacheCreationTokens"
            END,
            "cacheReadTokens" = CASE
              WHEN $34::boolean AND NOT ($27::bigint = ANY("appliedEventSeqs"))
              THEN "cacheReadTokens" + $21::bigint
              ELSE "cacheReadTokens"
            END,
            "costMicros"      = CASE
              WHEN $34::boolean AND NOT ($27::bigint = ANY("appliedEventSeqs"))
              THEN "costMicros" + $22::bigint
              ELSE "costMicros"
            END,
            "usageEventId"    = COALESCE($23, "usageEventId"),
            "modelSlug"       = COALESCE($24, "modelSlug"),
            "providerSlug"    = COALESCE($25, "providerSlug"),
            "usageOccurredAt" = COALESCE("usageOccurredAt", $26),
            "appliedEventSeqs" = CASE
              WHEN $34::boolean AND NOT ($27::bigint = ANY("appliedEventSeqs"))
              THEN array_append("appliedEventSeqs", $27::bigint)
              ELSE "appliedEventSeqs"
            END,
            "componentVersion" = COALESCE($28, "componentVersion"),
            "providerSource"   = COALESCE($29, "providerSource"),
            "tierKey"          = COALESCE($30, "tierKey"),
            "tierVersion"      = COALESCE($31, "tierVersion"),
            -- Accumulated under the SAME guard as appliedEventSeqs/tokens, so
            -- "recordCount vs cardinality(appliedEventSeqs)" stays a meaningful
            -- comparison for the retry paths no matter how many events land.
            "recordCount"     = CASE
              WHEN $34::boolean AND NOT ($27::bigint = ANY("appliedEventSeqs"))
              THEN "recordCount" + $32::integer
              ELSE "recordCount"
            END,
            "unpricedCallCount" = CASE
              WHEN $34::boolean AND NOT ($27::bigint = ANY("appliedEventSeqs"))
              THEN "unpricedCallCount" + $35::integer
              ELSE "unpricedCallCount"
            END
          WHERE "flowRunVertexResultId" = $36
            AND "organizationId" = $1::uuid
            AND "flowRunId" = $2::uuid
            AND "vertexId" = $3::text
            AND ("loopIterationPath" = $33::text OR ($33::text IS NULL AND "loopIterationPath" IS NULL))
            -- Let an OUT-OF-ORDER event through when it carries usage, not merely
            -- when it carries cost (SVC-BUG-038). $22>0 implies $34, so this only
            -- widens the gate — and it has to widen: a late-arriving zero-cost
            -- (pricing-miss) usage event would otherwise match no row at all and
            -- its tokens would be dropped on the floor. The per-column CASEs above
            -- still keep the write idempotent, and the status column has its own
            -- $17 >= "eventSeq" regression guard.
            AND ("eventSeq" <= $17::bigint OR $34::boolean)
          `,
          [
            ...upsertParams,
            existingRows[0].flowRunVertexResultId,
            // $37: a step that starts, or that is skipped and so has no start.
            [VertexResultStatusENUM.BUILDING, VertexResultStatusENUM.SKIPPED, VertexResultStatusENUM.CACHED].includes(input.status),
            // $38
            input.status === VertexResultStatusENUM.CACHED,
          ],
        );
      }

      // Step 3: accumulate MONEY onto flow_runs, and the calls whose cost is not known.
      // Skip if there is neither (it would be a no-op write), or the seq was already applied.
      // RETURNING captures the post-update total for the run.cost_rolled_up event.
      //
      // `organizationId` predicate is required (not just `flowRunId`) — the
      // dev-only installMissingOrgFilterGuard rejects tenant-scoped queries
      // without it, and adding the predicate also tightens the row lookup.
      //
      // NOTE: TypeORM's postgres driver returns [rows, rowCount] for UPDATE
      // queries (this differs from raw `pg` which returns just rows).
      if ((costMicros > 0n || unpricedCallCount > 0) && !seqAlreadyApplied) {
        // postgres driver returns [rows, rowCount] for UPDATE ... RETURNING.
        const updateResult = await mgr.query<[Array<{ totalCostMicros: string }>, number]>(
          `UPDATE "flow_runs" SET "totalCostMicros" = "totalCostMicros" + $1::bigint, "unpricedCallCount" = "unpricedCallCount" + $2::integer WHERE "flowRunId" = $3 AND "organizationId" = $4 RETURNING "totalCostMicros"`,
          [costMicros.toString(), unpricedCallCount, input.flowRunId, input.organizationId],
        );
        const [totalRows] = updateResult;
        newTotalMicros = totalRows[0]?.totalCostMicros ?? null;
        costDelta = costMicros;
      }
      return { costDelta, newTotalMicros };
    });

    const { costDelta, newTotalMicros } = txOut;

    // Step 4: emit events post-commit (fire-and-forget, best effort).
    // These fire only if the transaction committed successfully — if the
    // transaction throws, the awaited call above propagates the error and
    // the emits below are never reached. This mirrors the canonical svc
    // pattern in connectorInstance.service.ts.

    // run.cost_rolled_up — only when a new eventSeq applied a non-zero cost delta.
    if (newTotalMicros !== null && costDelta !== null && costDelta > 0n) {
      this.events.emit('run.cost_rolled_up', {
        organizationId: input.organizationId,
        flowRunId: input.flowRunId,
        deltaMicros: costDelta.toString(),
        newTotalMicros,
      });
    }

    // run.vertex.usage_recorded — whenever usage is present, regardless of dedup.
    if (usage) {
      this.events.emit('run.vertex.usage_recorded', {
        organizationId: input.organizationId,
        flowRunId: input.flowRunId,
        vertexId: input.vertexId,
        costMicros: costMicros.toString(),
        usageEventId: usage.usageEventId,
      });
    }
  }

  /**
   * High-level: take a wire RunEvent, derive the componentId, build the
   * upsert input, and commit. Returns whether a row was written (false for
   * non-vertex events like `run-started`).
   *
   * Pass `usage` when the event carries LLM token data; the cost columns +
   * `appliedEventSeqs` guard are handled by `upsertWithCost`.
   */
  async upsertFromEvent(event: RunEvent, eventSeq: string, usage?: UsageResultInput): Promise<boolean> {
    if (event.type === 'run-started' || event.type === 'run-finished' || event.type === 'loop-iteration-started' || event.type === 'loop-iteration-finished') {
      return false;
    }
    const component = await this.snapshotCache.getComponent(event.runId, event.vertexId);
    if (component == null) {
      // Unknown run/vertex — defensive, log and skip rather than persist a row
      // with an empty componentId that violates the dashboard's groupBy.
      this.logger.warn(`No componentId for runId=${event.runId} vertexId=${event.vertexId}; skipping upsert`);
      return false;
    }
    const orgId = await this.snapshotCache.getOrganizationId(event.runId);
    if (orgId == null) {
      this.logger.warn(`No organizationId for runId=${event.runId}; skipping upsert`);
      return false;
    }
    const input = mapEventToUpsert(event, component.componentId, component.componentVersion, orgId, eventSeq);
    if (!input) return false;
    await this.upsertWithCost({ ...input, usage });
    return true;
  }

  /**
   * Backfill `usageEventId` on a vertex result row after a successful retry.
   * Uses the writer repo (default injection) — this is a mutation.
   *
   * A `(flowRunId, vertexId)` pair can have MANY rows — one per loop iteration,
   * keyed `(flowRunId, vertexId, loopIterationPath)`. A blanket update on just the
   * pair would mis-attribute the retried usage event to every iteration. The
   * exact iteration that absorbed this event recorded its `eventSeq` in the
   * `appliedEventSeqs` array, so we target that single row via `= ANY(...)`.
   *
   * Org-scoped by `organizationId` (G-finding): this is a raw QueryBuilder
   * UPDATE, so it bypasses the dev-only `installMissingOrgFilterGuard` (which
   * only watches repository `find`/`findOne`). Without the predicate, a
   * corrupted or replayed usage-retry job carrying a cross-org `flowRunId`
   * could write a `usageEventId` onto another tenant's vertex-result row. The
   * caller (UsageRetryProcessor) has `orgId` on the job, so we thread it through
   * and make it the DB-layer guard.
   *
   * `eventSeq` must be the BARE bigint seq, never a `<seq>:<recordIndex>` token —
   * the caller folds it via `bareEventSeq` (SVC-BUG-084). Because that seq is
   * shared by every record of a multi-record event, a record-≥1 retry would
   * otherwise OVERWRITE the id record 0 already minted; the `usageEventId IS NULL`
   * predicate keeps `aggregateUsageResults`' documented "first record that
   * actually minted an event wins" contract, and makes the write a genuine
   * backfill (the only reason a retry job exists is that ingress minted nothing,
   * so the column is null on the single-record path anyway).
   */
  async setUsageEventId(orgId: string, flowRunId: string, vertexId: string, eventSeq: string, usageEventId: string): Promise<void> {
    await this.repo
      .createQueryBuilder()
      .update()
      .set({ usageEventId })
      .where('"flowRunId" = :flowRunId', { flowRunId })
      .andWhere('"vertexId" = :vertexId', { vertexId })
      .andWhere('"organizationId" = :orgId', { orgId })
      .andWhere('"usageEventId" IS NULL')
      // eventSeq is a bigint carried as a text param; cast to ::bigint so it
      // compares element-wise against the bigint[] column. Binding it as a JS
      // number would round any value above 2^53 (eventSeq is ~1.7e17) and match
      // ZERO rows — silently no-op'ing the backfill (P0.3 billing-integrity).
      .andWhere(':eventSeq::bigint = ANY("appliedEventSeqs")', { eventSeq })
      .execute();
  }

  /**
   * Idempotently mark an eventSeq as "parked" — its token-svc submission was
   * permanently rejected or aged out and durably traced in
   * dropped_llm_usage_records. The retry cron + age-out belt skip parked seqs and
   * the row drains once every applied seq is parked (or billed). Org-scoped
   * (carries the organizationId predicate the MissingOrgFilter guard requires);
   * only appends a seq that is in appliedEventSeqs and not already parked. eventSeq
   * is a bigint carried as text — cast ::bigint for element-wise array ops (never
   * bind as a JS number: eventSeq is ~1.7e17 and would round above 2^53, P0.3).
   */
  async parkEventSeq(orgId: string, flowRunId: string, vertexId: string, eventSeq: string): Promise<void> {
    await this.repo.query(
      `UPDATE "flow_run_vertex_results"
          SET "parkedEventSeqs" = array_append("parkedEventSeqs", $4::bigint)
        WHERE "flowRunId" = $1 AND "vertexId" = $2 AND "organizationId" = $3
          AND $4::bigint = ANY("appliedEventSeqs")
          AND NOT ($4::bigint = ANY("parkedEventSeqs"))`,
      [flowRunId, vertexId, orgId, eventSeq],
    );
  }

  /**
   * The rows of the steps that failed or timed out, in the order of the events, those of a
   * loop last. From the primary: the diagnosis asks straight after the run has ended, when
   * the replica may not have them yet. (svc-051-03)
   */
  async findFailed(orgId: string, flowRunId: string): Promise<FlowRunVertexResultResponseDTO[]> {
    const rows = await this.repo
      .createQueryBuilder('r')
      .where('r.flowRunId = :flowRunId', { flowRunId })
      .andWhere('r.organizationId = :organizationId', { organizationId: orgId })
      .andWhere('r.status IN (:...failed)', { failed: [VertexResultStatusENUM.FAILED, VertexResultStatusENUM.TIMED_OUT] })
      .orderBy('("r"."loopIterationPath" IS NOT NULL)', 'ASC')
      .addOrderBy('r.eventSeq', 'ASC')
      .limit(VERTEX_RESULTS_LIST_CAP)
      .getMany();
    return rows.map(toDTO);
  }

  /**
   * Read-replica: the per-vertex rows for a run in the order of the events, and whether there
   * are more. Rows without an event yet (`pendingEventSync`) are last.
   */
  async listByRunId(orgId: string, flowRunId: string): Promise<{ results: FlowRunVertexResultResponseDTO[]; truncated: boolean }> {
    // Assert ownership — a miss collapses both "wrong org" and "no such run" into
    // 404 (svc-flows-runs-9: the "don't confirm existence" idiom, standardized
    // across every run-scoped route — SSE, vertex-results, and runs detail/list).
    const owns = await this.readRuns.findOne({
      where: { flowRunId, organizationId: orgId },
      select: { flowRunId: true },
    });
    if (!owns) {
      throw new NotFoundException('flow run not found');
    }

    const rows = await this.readRepo
      .createQueryBuilder('r')
      .where('r.flowRunId = :flowRunId', { flowRunId })
      .andWhere('r.organizationId = :organizationId', { organizationId: orgId })
      // What stays within the limit: every step outside of a loop, then the iterations
      // that failed, then the others from the first one on. Those of a large loop used to
      // push out the steps after it. (svc-054-03)
      .orderBy(
        `CASE WHEN "r"."eventSeq" = 0 THEN 3
              WHEN "r"."loopIterationPath" IS NULL THEN 0
              WHEN "r"."status" IN ('${VertexResultStatusENUM.FAILED}', '${VertexResultStatusENUM.TIMED_OUT}') THEN 1
              ELSE 2 END`,
        'ASC',
      )
      .addOrderBy('r.eventSeq', 'ASC')
      // SVC-PERF-015: bound the worst case (a large loop can produce one row
      // per iteration) instead of returning an unbounded row set.
      // One more tells whether the list is whole (web-064-04).
      .limit(VERTEX_RESULTS_LIST_CAP + 1)
      .getMany();
    const kept = rows.slice(0, VERTEX_RESULTS_LIST_CAP);
    const [pending, known] = [kept.filter((row) => Number(row.eventSeq) === 0), kept.filter((row) => Number(row.eventSeq) !== 0)];
    // As BigInt: a seq is above 2^53.
    known.sort((a, b) => (BigInt(a.eventSeq) < BigInt(b.eventSeq) ? -1 : 1));
    return { results: [...known, ...pending].map(toDTO), truncated: rows.length > VERTEX_RESULTS_LIST_CAP };
  }

  /**
   * Read-replica: fetch full I/O payload for a single vertex result.
   *
   * `loopIterationPath` addresses ONE iteration exactly — the same key both
   * writers use (R2). Pass it whenever the caller has it; it is the only way to
   * reach a specific iteration of a NESTED loop, where several rows share an
   * `iterationIndex`. When it is absent, the query falls back to the pre-R2
   * `iterationIndex` predicate (see VERTEX_PAYLOAD_READ_ROW_SQL).
   *
   * `iterationIndex` is `null` for non-loop vertices (VERTEXFIX Task 6 — the
   * write path made this NULL-keyed in Task 3; the read path was out of that
   * scope and kept defaulting to 0, which never matches a NULL row and 404s
   * on every non-loop vertex). Loop iterations pass their numeric index.
   * VERTEX_PAYLOAD_READ_ROW_SQL's NULL-safe predicate handles both.
   *
   * The `inputPayload` and `outputPayload` columns have `select: false` on the
   * entity to avoid loading TOAST pages on every list call; raw SQL (rather
   * than a QueryBuilder `.select()`) is used here both to hydrate them
   * explicitly and because a null `iterationIndex` param binds awkwardly
   * through QueryBuilder (see VERTEX_PAYLOAD_READ_ROW_SQL's comment).
   *
   * Returns null payloads + non-null `payloadPurgedAt` when the retention
   * worker has purged them. Returns null payloads + null `payloadPurgedAt`
   * for pre-feature rows that never had payloads written.
   */
  async findPayload(
    orgId: string,
    flowRunId: string,
    vertexId: string,
    iterationIndex: number | null,
    loopIterationPath: string | null = null,
  ): Promise<{ componentId: string; inputPayload: Record<string, unknown> | null; outputPayload: Record<string, unknown> | null; payloadPurgedAt: string | null }> {
    // Assert run ownership — a miss collapses "wrong org" + "no such run" into 404
    // (svc-flows-runs-9: standardized "don't confirm existence" idiom).
    const owns = await this.readRuns.findOne({
      where: { flowRunId, organizationId: orgId },
      select: { flowRunId: true },
    });
    if (!owns) throw new NotFoundException('flow run not found');

    const rows: Array<{ flowRunVertexResultId: string; componentId: string; inputPayload: Record<string, unknown> | null; outputPayload: Record<string, unknown> | null; payloadPurgedAt: Date | null }> = await this.readRepo.query(
      VERTEX_PAYLOAD_READ_ROW_SQL,
      [
        flowRunId,
        vertexId,
        orgId,
        // A malformed path degrades to the iterationIndex fallback rather than
        // matching nothing; the controller rejects one with a 400 before we get
        // here, so this only guards non-HTTP callers.
        loopIterationPath !== null && LOOP_ITERATION_PATH_PATTERN.test(loopIterationPath) ? loopIterationPath : null,
        iterationIndex,
      ],
    );
    const row = rows[0];

    if (!row) throw new NotFoundException('vertex result not found');

    return {
      componentId: row.componentId,
      inputPayload: row.inputPayload ?? null,
      outputPayload: row.outputPayload ?? null,
      payloadPurgedAt: row.payloadPurgedAt?.toISOString() ?? null,
    };
  }

  /**
   * Internal write endpoint: upsert inputPayload / outputPayload onto the
   * vertex-result row identified by (flowRunId, vertexId, loopIterationPath).
   *
   * organizationId is derived server-side from the FlowRun FK — never
   * accepted from the caller. If the RunEventsConsumer already created the
   * row (from the Redis stream event) this merges the payload columns onto
   * it; if not, it creates a new row with the payload data and defers the
   * remaining columns until the Redis event arrives.
   *
   * Returns the resolved organizationId so the controller can log it without
   * a second DB round-trip.
   */
  async upsertPayload(
    flowRunId: string,
    dto: { vertexId: string; iterationIndex: number | null; loopIterationPath?: string | null; inputPayload?: Record<string, unknown> | null; outputPayload?: Record<string, unknown> | null },
  ): Promise<{ organizationId: string }> {
    // Cross-org by design: the internal endpoint receives flowRunId only;
    // we resolve organizationId from the FlowRun row on the read replica.
    const run = await this.readRuns.createQueryBuilder('r').comment('@cross-org: vertexPayloads internal endpoint resolves orgId from FlowRun row.').select(['r.flowRunId', 'r.organizationId']).where('r.flowRunId = :flowRunId', { flowRunId }).getOne();
    if (!run) {
      throw new NotFoundException('flow run not found');
    }

    // svc-flows-runs-2: validate the caller-supplied vertexId against the run's
    // flowSnapshot node set before writing. A compromised runner / leaked
    // SVC_INTERNAL_TOKEN must NOT be able to INSERT phantom-vertex rows (with
    // attacker-chosen payloads later served to the org's run viewer) for arbitrary
    // vertexIds. The node-id set is cached in FlowRunSnapshotCache (shared with the
    // RunEventsConsumer enrich path) so the steady-state path adds no DB round-trip.
    // `null` = run has no usable snapshot (empty graph) → allow; the runner remains
    // the trust boundary for token holders in that degenerate case.
    const known = await this.snapshotCache.isKnownVertex(flowRunId, dto.vertexId);
    if (known === false) {
      throw new BadRequestException(`vertexId '${dto.vertexId}' not found in run flowSnapshot`);
    }

    // Resolved through the SAME helper the run-events consumer uses, so the two
    // writers cannot key the row differently (R2). An old runner sends no path
    // and both fall back to iterationIndex-as-text.
    const loopIterationPath = resolveLoopIterationPath(dto.loopIterationPath, dto.iterationIndex);

    // Entity-typed partial; cast to QueryDeepPartialEntity at the repo boundary
    // below (TypeORM maps jsonb columns recursively and rejects the bare
    // Record<string, unknown> field type otherwise).
    const payloadFields: Partial<Pick<FlowRunVertexResult, 'inputPayload' | 'outputPayload'>> = {
      ...(dto.inputPayload != null ? { inputPayload: withStorableText(dto.inputPayload) } : {}),
      ...(dto.outputPayload != null ? { outputPayload: withStorableText(dto.outputPayload) } : {}),
    };
    const payloadUpdate = payloadFields as QueryDeepPartialEntity<FlowRunVertexResult>;

    // SVC-BUG-032 / SVC-BUG-039: the lookup→INSERT below is the OTHER half of
    // the write race. It now runs inside a transaction that takes the same
    // advisory lock (on the same key) as `upsertWithCost`, so this path and the
    // run-events consumer can no longer both SELECT-miss and both insert.
    //
    // This also retires the old `catch(isPgUniqueViolation)` retry that used to
    // wrap the INSERT: there is no unique constraint on the triple (the table is
    // RANGE-partitioned on createdAt, which any unique index would have to
    // include), so no 23505 could ever be raised and the catch was unreachable —
    // a false sense of safety, now replaced by an arbiter that actually holds.
    await this.dataSource.transaction(async (mgr) => {
      // BUG-QA-5: same bound as the consumer's transaction, and for the same
      // reason — this path is the OTHER contender for the advisory lock, so an
      // unbounded wait here is an unbounded stall there.
      await applyVertexUpsertTimeouts(mgr);
      await mgr.query(VERTEX_ROW_ADVISORY_LOCK_SQL, [vertexRowLockKey(flowRunId, dto.vertexId, loopIterationPath)]);

      // Partitioned tables cannot use ON CONFLICT without the partition key
      // (createdAt), so we use an explicit SELECT → INSERT/UPDATE instead. The
      // lookup is NULL-safe on loopIterationPath (VERTEX_PAYLOAD_ROW_LOOKUP_SQL) so
      // a non-loop vertex (path NULL) matches the consumer-created row instead of
      // INSERTing a duplicate stub.
      const existing: Array<{ flowRunVertexResultId: string }> = await mgr.query(VERTEX_PAYLOAD_ROW_LOOKUP_SQL, [flowRunId, dto.vertexId, loopIterationPath]);

      if (existing.length > 0) {
        await mgr.update(FlowRunVertexResult, existing[0].flowRunVertexResultId, payloadUpdate);
      } else {
        // Row doesn't exist yet — the event consumer hasn't processed the
        // vertex-started Redis event. Insert a stub carrying the payloads, keyed
        // on loopIterationPath (NULL for a non-loop vertex — the same key the
        // consumer uses). When the consumer's NULL-safe SELECT…FOR UPDATE lookup
        // (upsertWithCost) later matches this exact (flowRunId, vertexId,
        // loopIterationPath) row, its UPDATE branch fills in status/componentId/
        // eventSeq while leaving inputPayload/outputPayload untouched — so the two
        // writers converge on ONE row. VERTEX_PAYLOAD_READ_ROW_SQL's ordering
        // prefers the payload-bearing row for duplicates written BEFORE the
        // advisory lock landed, and migration 1780320000000 heals those.
        //
        // BUG-QA-5: `status` here is a PLACEHOLDER, not an observation — this
        // path cannot know whether the vertex is running, finished or failed.
        // The componentId/eventSeq sentinels mark the row as such so the read
        // path can serve `pendingEventSync: true` and clients stop rendering it
        // as an interrupted worker. See {@link isPendingEventSyncRow}.
        await mgr.insert(FlowRunVertexResult, {
          flowRunId,
          organizationId: run.organizationId,
          vertexId: dto.vertexId,
          iterationIndex: dto.iterationIndex,
          loopIterationPath,
          componentId: PENDING_EVENT_SYNC_COMPONENT_ID,
          status: VertexResultStatusENUM.BUILDING,
          eventSeq: PENDING_EVENT_SYNC_EVENT_SEQ,
          ...payloadFields,
        } as QueryDeepPartialEntity<FlowRunVertexResult>);
      }
    });

    return { organizationId: run.organizationId };
  }

  /**
   * Batched NULL of inputPayload / outputPayload on rows older than the
   * configured retention threshold. Rows are preserved — only the payload
   * TOAST data is released. Sets payloadPurgedAt to the current timestamp
   * so callers can distinguish "never had payloads" from "payloads purged".
   *
   * 1000-row batches with 100ms pauses to keep transaction duration short
   * and replication lag low. Mirrors pruneOlderThanDays pattern.
   *
   * Cross-org by design: retention sweep covers every org's rows. The
   * `@cross-org:` SQL comment opts the UPDATE out of the
   * MissingOrgFilter guard.
   */
  async purgePayloadsOlderThanDays(days: number): Promise<number> {
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const BATCH_SIZE = 1000;
    let totalPurged = 0;

    while (true) {
      const result = await this.repo
        .createQueryBuilder()
        .update(FlowRunVertexResult)
        .set({
          inputPayload: null,
          outputPayload: null,
          payloadPurgedAt: () => 'NOW()',
        })
        .where('"flowRunVertexResultId" IN (SELECT "flowRunVertexResultId" FROM flow_run_vertex_results WHERE "createdAt" < :cutoff AND "inputPayload" IS NOT NULL LIMIT :limit)', { cutoff, limit: BATCH_SIZE })
        .comment('@cross-org: retention purge sweeps all orgs by design.')
        .execute();

      const affected = result.affected ?? 0;
      totalPurged += affected;
      if (affected < BATCH_SIZE) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    return totalPurged;
  }

  /**
   * Batched DELETE of rows older than the configured retention. 10k per
   * batch, 100ms pause between batches — long-running transactions are bad
   * for replication lag and for concurrent writers. Mirrors SecretAccessLog
   * prune.
   *
   * Cross-org by design: TTL prune sweeps every org's rows. The
   * `@cross-org:` SQL comment opts the DELETE out of the MissingOrgFilter
   * guard.
   */
  async pruneOlderThanDays(days: number): Promise<number> {
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    let totalDeleted = 0;
    // Bound the loop to ~10M rows per invocation — defense against runaway
    // when the DELETE somehow doesn't reduce the candidate set.
    for (let i = 0; i < 1_000; i += 1) {
      const result = await this.repo
        .createQueryBuilder()
        .delete()
        .from('flow_run_vertex_results')
        .comment('@cross-org: TTL prune across all orgs')
        .where(
          `"flowRunVertexResultId" IN (
             SELECT "flowRunVertexResultId" FROM "flow_run_vertex_results"
             WHERE "createdAt" < :cutoff
             LIMIT 10000
           )`,
          { cutoff },
        )
        .execute();
      const affected = result.affected ?? 0;
      totalDeleted += affected;
      if (affected === 0) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return totalDeleted;
  }
}

/**
 * SEC-B-01 (security review, Flux B Task 21): the actual-served
 * provider/model of a KF-tier vertex must reach org users ONLY through the
 * TIER_MODEL_DISCLOSE-gated served-models endpoint — never this general
 * vertex-results read. Null `providerSource` (rows written before this
 * column existed, or a multi-record/multi-model vertex where
 * `aggregateUsageResults` already nulls modelSlug/providerSlug for the same
 * "no single representative identity" reason) is treated as unmasked/BYO —
 * acceptable pre-launch (test data, DB resettable).
 */
export function toDTO(row: FlowRunVertexResult): FlowRunVertexResultResponseDTO {
  const maskServedIdentity = row.providerSource === ProviderSourceENUM.KF_TIER;
  return {
    // BUG-QA-5: derived, never stored. See FlowRunVertexResultResponseDTO for
    // the client contract this field carries.
    pendingEventSync: isPendingEventSyncRow(row),
    flowRunVertexResultId: row.flowRunVertexResultId,
    organizationId: row.organizationId,
    flowRunId: row.flowRunId,
    vertexId: row.vertexId,
    loopVertexId: row.loopVertexId,
    iterationIndex: row.iterationIndex,
    // The upsert-key discriminator (R2). Serving it is what lets clients dedupe
    // and address nested-loop iterations, which share an iterationIndex — the
    // DTO field is optional only so svc kept compiling before this line landed.
    loopIterationPath: row.loopIterationPath,
    iterationTotal: row.iterationTotal,
    componentId: row.componentId,
    vendor: row.vendor,
    status: row.status,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    durationMs: row.durationMs,
    inputSummary: row.inputSummary,
    outputSummary: row.outputSummary,
    error: row.error,
    skipReason: row.skipReason,
    reusedFromRunId: row.reusedFromRunId,
    eventSeq: String(row.eventSeq),
    createdAt: row.createdAt.toISOString(),
    // Cost tracking fields (added 2026-05-21)
    inputTokens: String(row.inputTokens ?? '0'),
    outputTokens: String(row.outputTokens ?? '0'),
    cacheCreationTokens: String(row.cacheCreationTokens ?? '0'),
    cacheReadTokens: String(row.cacheReadTokens ?? '0'),
    costMicros: String(row.costMicros ?? '0'),
    unpricedCallCount: row.unpricedCallCount ?? 0,
    usageEventId: row.usageEventId ?? null,
    modelSlug: maskServedIdentity ? null : (row.modelSlug ?? null),
    providerSlug: maskServedIdentity ? null : (row.providerSlug ?? null),
    usageOccurredAt: row.usageOccurredAt ? row.usageOccurredAt.toISOString() : null,
  };
}
