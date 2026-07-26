import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Flow, FlowDiagnosis, FlowDiagnosisStatusENUM, FlowRun, FlowRunKindENUM, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import { BudgetExceededException } from '../../budget/exceptions/budgetExceeded.exception.js';
import { BudgetGate } from '../../budget/services/budgetGate.service.js';
import { AssistConfigService } from '../../assist-config/services/assist-config.service.js';
import { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { computeAdvisoryLockKey } from '../../orgVault/utils/advisoryLock.util.js';
import { isPlatformIncidentRunError } from '../../runs/platformIncidentError.util.js';
import { computeErrorSignature } from './errorSignature.util.js';

/**
 * Ordered skip vocabulary for the 10 eligibility gates. Every non-insert outcome
 * of {@link DiagnosisEligibilityService.evaluateAndCreate} resolves to exactly
 * one of these. Task 4's job + task 5's REST surface treat the `created` arm as
 * the only "work happened" signal.
 */
export type DiagnosisSkipReason = 'KILL_SWITCH' | 'FLOW_NOT_FOUND' | 'DISABLED' | 'NOT_FULL_RUN' | 'RUN_NOT_FOUND' | 'PLATFORM_INCIDENT' | 'NO_ERROR_CONTEXT' | 'SAME_ERROR' | 'COOLDOWN' | 'ASSIST_NOT_CONFIGURED' | 'BUDGET' | 'LOCK_BUSY';

export type EvaluateAndCreateResult = { created: FlowDiagnosis } | { skipped: DiagnosisSkipReason };

/** Loose read of the FlowRun.error jsonb — its shape varies by producer ({type,message} from the
 *  reconciler/sweep; {errorType,errorMessage} from the terminal bridge). Read both spellings. */
interface RunErrorJson {
  type?: string | null;
  errorType?: string | null;
  code?: string | null;
  errorCode?: string | null;
  message?: string | null;
  errorMessage?: string | null;
}

/** The producer-agnostic `type` of a FlowRun.error jsonb (both spellings). */
function readRunErrorType(error: unknown): string | null {
  const e = (error ?? null) as RunErrorJson | null;
  return e?.type ?? e?.errorType ?? null;
}

/**
 * AUTODIAG task 3 — the eligibility trigger. Consumes a terminal run-failure and
 * decides, through 10 ordered gates, whether to create a PENDING FlowDiagnosis
 * row. The final insert runs under a per-(org, flow) Postgres advisory lock so
 * that concurrent failures of the same flow elect exactly one diagnosis winner.
 *
 * Reads use the `'read'` replica; the insert uses the writer. Every query is
 * org-scoped (the dev/CI missing-org-filter guard throws otherwise).
 */
@Injectable()
export class DiagnosisEligibilityService {
  private readonly log = new Logger(DiagnosisEligibilityService.name);

  constructor(
    @InjectRepository(FlowDiagnosis) private readonly diagWrite: Repository<FlowDiagnosis>,
    @InjectRepository(FlowDiagnosis, 'read') private readonly diagRead: Repository<FlowDiagnosis>,
    @InjectRepository(FlowRun, 'read') private readonly runRead: Repository<FlowRun>,
    @InjectRepository(Flow, 'read') private readonly flowRead: Repository<Flow>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly vertexResults: FlowRunVertexResultService,
    private readonly assistConfig: AssistConfigService,
    private readonly budget: BudgetGate,
    private readonly events: KFEventEmitterV2,
  ) {}

  async evaluateAndCreate(payload: { organizationId: string; flowRunId: string }): Promise<EvaluateAndCreateResult> {
    const { organizationId, flowRunId } = payload;

    // Gate 1 — kill switch. Read at CALL time (not module load) so ops can flip it
    // without a redeploy and tests can toggle it per-case. Only an explicit
    // 'false' disables; unset/anything-else leaves auto-diagnosis on.
    if (process.env.AUTO_DIAGNOSIS_ENABLED === 'false') return { skipped: 'KILL_SWITCH' };

    // Gate 2 — the failed run itself (org-scoped).
    const run = await this.runRead.findOne({ where: { flowRunId, organizationId } });
    if (!run) return { skipped: 'RUN_NOT_FOUND' };

    // Gate 3 — platform incident, not a flow defect. Runs force-FAILED by a svc
    // sweeper (boot reconciler, agent-offline sweep) carry a `run.error.type` from
    // the closed PLATFORM_INCIDENT_RUN_ERROR vocabulary. Diagnosing those asks an
    // LLM "why did the svc pod restart?" — a guaranteed-useless answer we would pay
    // for once per affected flow. Sits FIRST among the run-derived gates because the
    // storm it exists to stop is a boot-time burst: every stranded run in the fleet
    // emits run.failed at once, and the per-(org, flow) SAME_ERROR/cooldown de-dupe
    // does NOT collapse a fan-out that spans flows.
    const runErrorType = readRunErrorType(run.error);
    if (isPlatformIncidentRunError(runErrorType)) {
      this.log.debug(`diagnosis skipped for run=${flowRunId}: platform-incident origin (error.type=${runErrorType})`);
      return { skipped: 'PLATFORM_INCIDENT' };
    }

    // Gate 4 — the owning flow (org-scoped) + feature toggle.
    const flow = await this.flowRead.findOne({ where: { flowId: run.flowId, organizationId } });
    if (!flow) return { skipped: 'FLOW_NOT_FOUND' };
    if (!flow.autoDiagnoseEnabled) return { skipped: 'DISABLED' };

    // Gate 5 — only whole-graph runs. A PARTIAL run exercises a subgraph and its
    // failure is not representative of the flow's health.
    if (run.kind !== FlowRunKindENUM.FULL) return { skipped: 'NOT_FULL_RUN' };

    // Gate 6 — build the error signature from the failing vertices + run.error.
    const vertexResults = await this.vertexResults.findByRunId(organizationId, flowRunId);
    const failingVertices = vertexResults.filter((v) => v.status === VertexResultStatusENUM.FAILED || v.status === VertexResultStatusENUM.TIMED_OUT);
    const runErr = (run.error ?? null) as RunErrorJson | null;
    if (failingVertices.length === 0 && !runErr) return { skipped: 'NO_ERROR_CONTEXT' };
    const signature = computeErrorSignature({
      errorType: runErrorType,
      errorCode: runErr?.code ?? runErr?.errorCode ?? null,
      message: runErr?.message ?? runErr?.errorMessage ?? null,
      failingVertices: failingVertices.map((v) => ({ vertexId: v.vertexId, componentId: v.componentId, errorCode: v.error?.code ?? null })),
    });

    // Gates 7-8 — same-error de-dupe + cooldown (outer check on the read replica;
    // re-checked writer-consistently inside the lock).
    const dedupe = await this.evaluateSameErrorOrCooldown(this.diagRead, organizationId, run.flowId, signature, flow.autoDiagnoseCooldownHours, Date.now());
    if (dedupe) return { skipped: dedupe };

    // Gate 9 — Assist must be configured for this org to run the diagnosis.
    const assist = await this.assistConfig.resolveForOrg(organizationId);
    if (assist.status !== 'OK') return { skipped: 'ASSIST_NOT_CONFIGURED' };

    // Gate 10 — org must be within budget AND have flux credits. Both fail-open in
    // BudgetGate on token-svc outage; only an explicit BudgetExceededException skips.
    try {
      await this.budget.assertCanProceed(organizationId);
      await this.budget.assertCreditsAvailable(organizationId);
    } catch (err) {
      if (err instanceof BudgetExceededException) return { skipped: 'BUDGET' };
      throw err;
    }

    return this.insertUnderLock(organizationId, run, signature, flow.autoDiagnoseCooldownHours);
  }

  /**
   * Gates 7-8. Returns 'SAME_ERROR' when the latest diagnosis for this (org, flow)
   * carries the identical signature and actually is (or is becoming) a diagnosis —
   * regardless of how old it is (a recurring identical failure that was already
   * diagnosed is never re-diagnosed). Otherwise returns 'COOLDOWN' when that latest
   * diagnosis is younger than the flow's cooldown window. `null` = clear.
   *
   * A FAILED latest row is deliberately excluded from the SAME_ERROR match: the
   * single LLM attempt errored (or the boot sweep orphaned it), so no diagnosis was
   * ever produced. Matching it would dead-end the signature permanently — one
   * transient provider blip and this flow's identical failures could never be
   * diagnosed again, with the manual button hidden by that same FAILED row. FAILED
   * instead falls through to COOLDOWN, which bounds the retry to one attempt per
   * cooldown window. PENDING/RUNNING still match: those are the in-flight winner's
   * own row, and the in-lock re-check below depends on that to elect one winner
   * (cooldownHours is @IsIn([1,6,24]), never 0, but single-winner correctness must
   * not rest on the cooldown arm).
   *
   * `repo` selects which pool answers the read. The OUTER (pre-lock) check passes
   * the read replica — it is a best-effort optimization, so replica lag there only
   * costs a wasted lock acquisition, never correctness. The IN-LOCK re-check passes
   * the WRITER (`diagWrite`): the winning insert commits on the writer, so a
   * straggler that acquires the lock just after the winner committed+released MUST
   * read writer-consistent state or it would miss the winner's row and double-insert
   * (duplicate LLM call + flux-credit spend; flow_diagnoses has no @Unique backstop).
   */
  private async evaluateSameErrorOrCooldown(repo: Repository<FlowDiagnosis>, organizationId: string, flowId: string, signature: string, cooldownHours: number, nowMs: number): Promise<DiagnosisSkipReason | null> {
    const latest = await repo.findOne({
      where: { organizationId, flowId },
      order: { standardFields: { createdDate: 'DESC' } },
    });
    if (!latest) return null;
    if (latest.errorSignature === signature && latest.status !== FlowDiagnosisStatusENUM.FAILED) return 'SAME_ERROR';
    const createdMs = latest.standardFields?.createdDate ? new Date(latest.standardFields.createdDate).getTime() : 0;
    if (createdMs > nowMs - cooldownHours * 3_600_000) return 'COOLDOWN';
    return null;
  }

  /**
   * Single-winner insert. Acquires the per-(org, flow) advisory lock on a pinned
   * QueryRunner (`pg_try_advisory_lock`, non-blocking — a busy lock skips as
   * LOCK_BUSY rather than waiting), re-checks gates 7-8 inside the lock (a prior
   * winner may have inserted between the outer check and lock acquisition), then
   * writes the PENDING row via the WRITER repo and emits `diagnosis.created`.
   *
   * Per the advisory-lock deadlock-avoidance invariant (orgVault.service.ts): the
   * pinned runner is used ONLY for the two lock SQL statements; all other work
   * (the re-check read, the insert) uses the injected repos, which draw separate
   * pooled connections. The runner is always released in `finally`.
   */
  private async insertUnderLock(organizationId: string, run: FlowRun, signature: string, cooldownHours: number): Promise<EvaluateAndCreateResult> {
    const lockKey = computeAdvisoryLockKey(organizationId, `diagnose:${run.flowId}`);
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    let acquired = false;
    try {
      const probe = (await runner.query('SELECT pg_try_advisory_lock($1) AS acquired', [lockKey])) as Array<{ acquired: boolean }>;
      if (!probe[0]?.acquired) {
        this.log.debug(`diagnosis lock busy for org=${organizationId} flow=${run.flowId} — skipping (LOCK_BUSY)`);
        return { skipped: 'LOCK_BUSY' };
      }
      acquired = true;

      // In-lock re-check reads the WRITER pool so it sees the winner's just-committed
      // row despite replica lag. Uses the injected repo (separate pooled connection),
      // NOT the pinned runner — that stays reserved for the two lock statements only,
      // per the orgVault deadlock-avoidance invariant.
      const dedupe = await this.evaluateSameErrorOrCooldown(this.diagWrite, organizationId, run.flowId, signature, cooldownHours, Date.now());
      if (dedupe) return { skipped: dedupe };

      const created = await this.diagWrite.save(
        this.diagWrite.create({
          organizationId,
          flowId: run.flowId,
          flowRunId: run.flowRunId,
          flowVersionId: run.flowVersionId ?? null,
          errorSignature: signature,
          status: FlowDiagnosisStatusENUM.PENDING,
        }),
      );
      this.events.emit('diagnosis.created', {
        diagnosisId: created.diagnosisId,
        organizationId,
        flowId: run.flowId,
        flowRunId: run.flowRunId,
      });
      return { created };
    } finally {
      if (acquired) {
        try {
          await runner.query('SELECT pg_advisory_unlock($1)', [lockKey]);
        } finally {
          await runner.release();
        }
      } else {
        await runner.release();
      }
    }
  }
}
