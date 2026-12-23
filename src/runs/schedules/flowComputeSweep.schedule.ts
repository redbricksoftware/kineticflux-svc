import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { metrics } from '@opentelemetry/api';
import type { Counter } from '@opentelemetry/api';
import { FlowRun } from '@kineticflux/shared-dto';
import { posIntEnv } from '../../shared/config/posIntEnv.js';
import { FlowComputeChargeService, TERMINAL_STATUSES, type FlowComputeChargeOutcome } from '../services/flowComputeCharge.service.js';

const SWEEP_NAME = 'flow-compute-sweep';
const SWEEP_INTERVAL_MS = posIntEnv(process.env.FLOW_COMPUTE_SWEEP_INTERVAL_MS, 5 * 60_000, 1_000);

export const SWEEP_BATCH_SIZE = 200;

/**
 * How long a terminal run is left alone before the sweep claims it. The
 * terminal-event listener charges within milliseconds in the common case; this
 * window keeps the sweep from racing it and spending a token-svc round-trip to
 * be told "already recorded".
 */
export const SWEEP_GRACE_SECONDS = 120;

/**
 * Built from the service's own terminal set so the two can never disagree about
 * what "terminal" means. These are enum values, not user input — no injection
 * surface — but they are still the only interpolated fragment in the statement.
 */
const TERMINAL_STATUS_SQL = [...TERMINAL_STATUSES].map((s) => `'${s}'`).join(', ');

/**
 * The candidate SELECT, exported so the integration tier can run the real
 * predicate against real Postgres rather than a paraphrase of it (same
 * discipline as `ORPHANED_VERTEX_ID_SUBQUERY`). `$1` is the batch size, `$2` the
 * grace window in seconds. `$3` and `$4` are the last row of the batch before (or
 * NULL), and `$5` the organizations to leave out.
 *
 * Finished, terminal, past the grace window, still unmarked, and either started or
 * ended while it waited for its next attempt (`startedAt` is null then, but earlier
 * attempts have computed). Each half has the exact shape of its partial index,
 * `idx_flow_runs_compute_uncharged` and `idx_flow_runs_compute_uncharged_waiting`.
 * Drop a clause and the sweep falls off the index onto a sequential scan of every run
 * ever executed.
 *
 * Cross-org by design: this is a system sweep with no request org, so it carries
 * the marker the dev-time org-filter guard requires on a tenant-scoped table.
 * Each row is then charged through an org-scoped lookup, so nothing downstream
 * reads across tenants.
 */
const uncharged = (begun: string) => `(
  SELECT "flowRunId", "organizationId", "finishedAt"
    FROM "flow_runs"
   WHERE "computeChargedAt" IS NULL
     AND ${begun}
     AND "finishedAt" IS NOT NULL
     AND "finishedAt" < NOW() - make_interval(secs => $2)
     AND "status" IN (${TERMINAL_STATUS_SQL})
     AND ($3::timestamptz IS NULL OR ("finishedAt", "flowRunId") > ($3::timestamptz, $4::uuid))
     AND "organizationId"::text <> ALL($5::text[])
   ORDER BY "finishedAt" ASC, "flowRunId" ASC
   LIMIT $1)`;
export const UNCHARGED_TERMINAL_RUNS_SQL = `/* @cross-org: system flow-compute sweep re-drives uncharged terminal runs for every org */
  SELECT "flowRunId", "organizationId", "finishedAt"::text AS "finishedAt" FROM (
    ${uncharged('"startedAt" IS NOT NULL')}
    UNION ALL
    ${uncharged('"startedAt" IS NULL AND "computeAttempts" IS NOT NULL')}
  ) runs
   ORDER BY runs."finishedAt" ASC, "flowRunId" ASC
   LIMIT $1`;

interface UnchargedRunRow {
  flowRunId: string;
  organizationId: string;
  /** As Postgres writes it: a Date has no microseconds. */
  finishedAt: string;
}

/**
 * Catch-up net for flow-compute charges the terminal-run listener missed.
 *
 * The listener is best-effort by construction: it fires off the charge to the
 * side of a synchronous event bus, so a pod that dies mid-POST, a token-svc
 * blip, or an event that never reached a listener all leave a started, finished
 * run with a NULL `computeChargedAt` — unbilled compute. This sweep re-drives
 * exactly those rows off the partial index the migration added.
 *
 * No leader lock, deliberately. Every charge is keyed on the flowRunId, so two
 * replicas sweeping the same row bill it once and the loser gets the winner's
 * event back (same precedent as UsageEventRetrySchedule). What that costs is a
 * duplicate round-trip, and the grace window above already makes those rare.
 *
 * The batch stops on the first TRANSIENT failure — token-svc being down means
 * the other 199 rows will fail identically, and they keep until the next tick.
 * A PERMANENT rejection does not stop it: those rows are our own defect and,
 * because the batch is ordered oldest-first, one of them would otherwise sit at
 * the head of every future batch and starve everything behind it. For the same
 * reason rejected rows do not count towards the size of a pass, which goes on
 * behind them, and an organization that token-svc does not know is asked for once
 * in a pass and then left out: it can have more stuck runs than a batch holds.
 * Rejections have a limit of their own (svc-992-05); the next pass goes on where
 * this one stopped, and starts over once it has seen the last row.
 */
@Injectable()
export class FlowComputeSweepSchedule implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(FlowComputeSweepSchedule.name);
  private readonly sweptCounter: Counter;
  /** Guards against a slow tick overlapping the next one on a long backlog. */
  private running = false;
  /** The last row that was dealt with, until a pass reaches the end. */
  private after: UnchargedRunRow | undefined;

  constructor(
    @InjectRepository(FlowRun, 'read') private readonly runsRead: Repository<FlowRun>,
    private readonly charges: FlowComputeChargeService,
    private readonly scheduler: SchedulerRegistry,
  ) {
    this.sweptCounter = metrics.getMeter('kf-svc').createCounter('kf.flow_compute_sweep.runs_total', {
      description: 'Runs handled by the flow-compute catch-up sweep, by charge outcome',
    });
  }

  onModuleInit(): void {
    const ref = setInterval(() => {
      void this.runOnce();
    }, SWEEP_INTERVAL_MS);
    this.scheduler.addInterval(SWEEP_NAME, ref);
    this.log.log(`flow-compute sweep registered: every ${SWEEP_INTERVAL_MS}ms`);
  }

  onModuleDestroy(): void {
    try {
      this.scheduler.deleteInterval(SWEEP_NAME);
    } catch {
      // not registered (e.g. init never ran in a unit test) — nothing to clear
    }
  }

  /**
   * One sweep pass. Never throws: it runs off a timer with no caller to catch
   * for it, so a DB blip must not surface as an unhandled rejection.
   */
  async runOnce(): Promise<void> {
    if (this.running) {
      this.log.warn('flow-compute sweep still running from the previous tick — skipping this one');
      return;
    }
    this.running = true;
    try {
      await this.sweep();
    } catch (err) {
      this.log.error(`flow-compute sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.running = false;
    }
  }

  private async sweep(): Promise<void> {
    const unknownOrgs = new Set<string>();
    let left = SWEEP_BATCH_SIZE;
    let rejectionsLeft = SWEEP_BATCH_SIZE;
    for (;;) {
      const rows = await this.pickUncharged(this.after, [...unknownOrgs]);
      if (rows.length > 0) this.log.log(`flow-compute sweep: ${rows.length} uncharged terminal runs`);
      for (const row of rows) {
        if (unknownOrgs.has(row.organizationId)) {
          this.after = row;
          continue;
        }
        const outcome = await this.charges.chargeForRun(row.flowRunId, row.organizationId);
        this.sweptCounter.add(1, { outcome });
        if (this.shouldBreak(outcome)) {
          this.log.warn(`flow-compute sweep: token-svc unreachable at run ${row.flowRunId} — deferring the rest of the batch to the next tick`);
          return;
        }
        this.after = row;
        if (outcome === 'failed_unknown_org') unknownOrgs.add(row.organizationId);
        const rejected = outcome === 'failed_unknown_org' || outcome === 'failed_permanent';
        if (rejected ? --rejectionsLeft === 0 : --left === 0) return;
      }
      if (rows.length < SWEEP_BATCH_SIZE) {
        this.after = undefined;
        return;
      }
    }
  }

  /** Only "token-svc / the DB is unavailable" ends the batch — see the class doc. */
  private shouldBreak(outcome: FlowComputeChargeOutcome): boolean {
    return outcome === 'failed_transient';
  }

  private pickUncharged(after: UnchargedRunRow | undefined, withoutOrgs: string[]): Promise<UnchargedRunRow[]> {
    return this.runsRead.query<UnchargedRunRow[]>(UNCHARGED_TERMINAL_RUNS_SQL, [SWEEP_BATCH_SIZE, SWEEP_GRACE_SECONDS, after?.finishedAt ?? null, after?.flowRunId ?? null, withoutOrgs]);
  }
}
