import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowDiagnosis, FlowDiagnosisStatusENUM } from '@kineticflux/shared-dto';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';

/**
 * How long a diagnosis may sit in a non-terminal status (PENDING waiting for the
 * fire-and-forget job to pick it up, or RUNNING mid-flight) before the boot sweep
 * treats it as orphaned. The job's own hard ceiling is 120s (the LLM abort), so
 * 10 minutes is far past any legitimate in-flight diagnosis. Override via
 * `DIAGNOSIS_ORPHAN_STALE_MS`.
 *
 * SVC-DIAG-20: `parseInt(env ?? default, 10)` fails OPEN here in a way that is
 * invisible — a typo yields NaN, `new Date(Date.now() - NaN)` is an Invalid Date,
 * and the parameterized `"createdDate" < :threshold` then errors inside the driver.
 * `onApplicationBootstrap`'s never-crash-boot handler catches and logs that, so the
 * sweep becomes a permanent no-op with no alarm while orphaned PENDING/RUNNING
 * diagnoses spin in the UI forever. `requirePosIntEnv` instead refuses to load on a
 * malformed operator-set value — the same treatment the sibling `runsReconciler`
 * staleness knobs got.
 */
const DIAGNOSIS_ORPHAN_STALE_MS = requirePosIntEnv('DIAGNOSIS_ORPHAN_STALE_MS', process.env.DIAGNOSIS_ORPHAN_STALE_MS, 10 * 60 * 1000);

/**
 * `@cross-org:` marker for the sweep's `.comment(...)`. The dev/CI
 * missing-org-filter guard trips on an org-less predicate against the tenant
 * `flow_diagnoses` table; this marker opts the legitimately cross-org boot
 * reconciler out of it (same idiom as `runsReconciler.service`).
 */
const DIAGNOSIS_SWEEP_CROSS_ORG_COMMENT = '@cross-org: boot reconciler force-fails orphaned PENDING/RUNNING diagnoses across all orgs';

/**
 * AUTODIAG task 4 — boot-time orphan sweep for `flow_diagnoses`.
 *
 * The diagnosis job is dispatched fire-and-forget from the eligibility consumer.
 * If svc is killed (rolling deploy / OOM / SIGKILL) between the PENDING insert and
 * the job's terminal write, the row is stranded PENDING (job never ran) or RUNNING
 * (job died mid-flight) forever — the UI would show a permanently spinning badge.
 *
 * On every boot we force-fail every PENDING/RUNNING row older than the stale
 * threshold to FAILED/ORPHANED in one cross-org UPDATE. Like the vertex-row
 * reconciler this is a pure data-convergence sweep and emits no per-row event
 * (there is no consumer that must react at boot; task 5's REST reads the row).
 * Runs `OnApplicationBootstrap` and NEVER throws — a failed sweep must not block
 * svc from starting.
 */
@Injectable()
export class DiagnosisSweepService implements OnApplicationBootstrap {
  private readonly log = new Logger(DiagnosisSweepService.name);

  constructor(@InjectRepository(FlowDiagnosis) private readonly diagWrite: Repository<FlowDiagnosis>) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.reconcileOrphanedDiagnoses();
    } catch (err) {
      // Never crash boot — a failed sweep is strictly better than svc not starting.
      this.log.error('Startup diagnosis sweep failed — svc continuing without diagnosis reconciliation', err instanceof Error ? err.stack : String(err));
    }
  }

  /** Exposed for testing. Flips stale PENDING/RUNNING diagnoses → FAILED/ORPHANED. */
  async reconcileOrphanedDiagnoses(): Promise<{ failedCount: number }> {
    const threshold = new Date(Date.now() - DIAGNOSIS_ORPHAN_STALE_MS);
    const res = await this.diagWrite
      .createQueryBuilder()
      .update(FlowDiagnosis)
      .set({ status: FlowDiagnosisStatusENUM.FAILED, failReason: 'ORPHANED' })
      .where('status IN (:...statuses)', { statuses: [FlowDiagnosisStatusENUM.PENDING, FlowDiagnosisStatusENUM.RUNNING] })
      .andWhere('"createdDate" < :threshold', { threshold })
      .comment(DIAGNOSIS_SWEEP_CROSS_ORG_COMMENT)
      .execute();

    const failedCount = res.affected ?? 0;
    if (failedCount > 0) {
      this.log.warn(`Startup diagnosis sweep: force-failed ${failedCount} orphaned PENDING/RUNNING diagnosis row(s) → FAILED (ORPHANED)`);
    } else {
      this.log.log('Startup diagnosis sweep: no orphaned diagnosis rows found');
    }
    return { failedCount };
  }
}
