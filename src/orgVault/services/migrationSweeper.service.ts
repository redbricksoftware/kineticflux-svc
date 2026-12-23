import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { type EntityManager, Repository } from 'typeorm';
import { Cron } from '@nestjs/schedule';
import { SecretRef, SecretAccessLog } from '@kineticflux/shared-dto';
import { SecretAccessActionENUM, SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto/secrets/secretAccessLog.enum';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/enums/secretRefMigrationState.enum';
import { SecretValuePurgeService } from '../../secretRefs/services/secretValuePurge.service.js';
import { VaultClient } from '../../secretRefs/services/vault.client.js';
import { OldSecretPathService } from './oldSecretPath.service.js';
import { KekRetirementService } from './kekRetirement.service.js';
import { VaultHandoverService } from './vaultHandover.service.js';
import { PRE_MIGRATION_VERSION_META_KEY } from './orgVault.service.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';

const LOCK_NAME = 'cron:orgvault-migration-sweeper';
const LOCK_TTL_MS = 4 * 60 * 1000; // 4 min — sweep runs every 5 min, generously above expected duration

/**
 * How long a row may keep failing at the full every-5-minute cadence before the
 * sweeper declares its retry budget exhausted.
 *
 * Both sweep loops only write on SUCCESS, so a row that keeps failing keeps its
 * original `updatedDate` — row age IS the per-row attempt counter, with no
 * column to add and no per-row COUNT query. At the 5-minute tick the default 60
 * minutes buys ~12 attempts per row.
 */
export const ABANDON_AFTER_MS = requirePosIntEnv('VAULT_MIGRATION_SWEEP_ABANDON_AFTER_MS', process.env['VAULT_MIGRATION_SWEEP_ABANDON_AFTER_MS'], 60 * 60 * 1000, 60_000);

/**
 * Cadence a past-budget ("cold") row is retried at instead of every tick.
 *
 * Deliberately a slower cadence rather than a permanent stop. A Vault outage
 * fails EVERY stuck row at once, so a hard give-up would convert a two-hour
 * outage into permanently wedged rows that an operator has to unstick by hand —
 * strictly worse than the hammering it replaces. Slowing 5 min → 60 min cuts
 * outage-time Vault load and log volume ~12x while keeping self-heal on
 * recovery; the operator alert below is what makes the condition actionable.
 */
export const COLD_RETRY_INTERVAL_MS = requirePosIntEnv('VAULT_MIGRATION_SWEEP_COLD_RETRY_MS', process.env['VAULT_MIGRATION_SWEEP_COLD_RETRY_MS'], 60 * 60 * 1000, 60_000);

/** Which sweep loop a bounded-retry bookkeeping entry belongs to. */
type SweepLoop = 'rollback' | 'destroy';

/**
 * MigrationSweeperService
 *
 * Runs every 5 minutes and finishes what an operation on an organization's
 * vault left behind when Vault or this process failed:
 *  - values in Vault KV that no secret uses (SecretValuePurgeService);
 *  - KEK versions that no secret uses (KekRetirementService);
 *  - encrypted secrets at the paths of earlier versions, with plaintext below them (OldSecretPathService);
 *  - the two leftovers of the migration of EARLIER versions of svc, below. It
 *    overwrote the plaintext in place, so it had states in between; the present
 *    one has none.
 *
 * Stuck MIGRATING refs (spec §8.5): bring the path back to the plaintext, reset
 * the row to PHASE1, and write a MIGRATION_ROLLBACK audit-log entry. This is
 * crypto-free (SVC-BUG-315) — it needs no K_derived, so it runs even while the
 * org vault is locked.
 *
 * Both work under the lock of the row they are about, and look at it again
 * first: it may have been deleted or got a new value since the scan.
 *
 * Cron infrastructure: uses @nestjs/schedule (@Cron decorator). ScheduleModule
 * is already registered in app.module.ts — no additional wiring needed here.
 *
 * PHASE2 destroy-retry (spec §8.5 step 3, SVC-TEST-005): each tick also
 * destroys retained plaintext KV versions for PHASE2 refs whose inline
 * best-effort destroy failed (marker: SecretRef.pendingKvDestroyVersion, set
 * atomically with the PHASE2 commit). The destroy is a pure Vault metadata
 * op, so unlike the rollback it does NOT need K_derived and runs even while
 * the org vault is locked.
 *
 * BOUNDED RETRY (RW-SVC). Both loops are Vault-dependent, and both used to
 * retry every candidate row on every 5-minute tick forever. During a Vault
 * outage that means every stuck row hammers a dependency that is already down,
 * writes a failure audit row and an ERROR line per row per tick, and produces no
 * signal an operator can act on — the rows stay MIGRATING (so `resolve` 503s)
 * for the whole outage either way. {@link ABANDON_AFTER_MS} bounds the
 * full-cadence attempts per row; past it the row is reported ONCE at ERROR,
 * counted on `kf.vault_migration_sweep.retry_budget_exhausted_total`, restated
 * once per tick as a standing WARN, and retried only every
 * {@link COLD_RETRY_INTERVAL_MS} thereafter.
 */
@Injectable()
export class MigrationSweeperService {
  private readonly logger = new Logger(MigrationSweeperService.name);

  /** A MIGRATING row older than 2 minutes is considered stuck. */
  private static readonly STALE_THRESHOLD_MS = 2 * 60 * 1000;

  /**
   * `<loop>:<secretRefId>` → epoch ms of the last attempt made after the row's
   * retry budget was exhausted. Bounded by the number of past-budget rows: every
   * tick prunes entries for rows the query no longer returns (recovered, deleted,
   * or back inside the budget). Process-local by design — the sweep runs on one
   * leader pod at a time, and a leadership change or restart only makes a cold
   * row retry sooner, which fails toward recovery.
   */
  private readonly lastColdAttemptAt = new Map<string, number>();

  /** Keys already reported at ERROR, so the per-row alert fires once, not per tick. */
  private readonly coldReported = new Set<string>();

  constructor(
    @InjectRepository(SecretRef, 'read')
    private readonly secretRefRead: Repository<SecretRef>,
    @InjectRepository(SecretRef)
    private readonly secretRefWrite: Repository<SecretRef>,
    @InjectRepository(SecretAccessLog)
    private readonly secretAccessLogWrite: Repository<SecretAccessLog>,
    private readonly vaultClient: VaultClient,
    private readonly leaderLock: RedisLeaderLockService,
    private readonly handovers: VaultHandoverService,
    private readonly values: SecretValuePurgeService,
    private readonly keks: KekRetirementService,
    private readonly oldPaths: OldSecretPathService,
  ) {}

  @Cron('*/5 * * * *')
  async sweep(): Promise<void> {
    const won = await this.leaderLock.acquire(LOCK_NAME, LOCK_TTL_MS).catch(() => false);
    if (!won) {
      this.logger.debug('MigrationSweeper: did not acquire leader lock — skipping tick');
      return;
    }
    try {
      await this.doSweep();
    } finally {
      await this.leaderLock.release(LOCK_NAME);
    }
  }

  private async doSweep(): Promise<void> {
    const now = Date.now();
    const cutoff = new Date(now - MigrationSweeperService.STALE_THRESHOLD_MS);
    await this.rollbackStuckMigrating(cutoff, now);
    await this.retryPendingPlaintextDestroys(cutoff, now);
    await this.handovers.sweep();
    await this.keks.sweep();
    await this.oldPaths.sweep();
    await this.values.sweep();
  }

  /** Run `work` with the row as it is now, locked. False when it is no longer in `state` at the path it was seen at. */
  private async withLockedRef(seen: SecretRef, state: SecretRefMigrationStateENUM, work: (ref: SecretRef, em: EntityManager) => Promise<void>): Promise<boolean> {
    const { secretRefId, organizationId, vaultPath } = seen;
    return this.secretRefWrite.manager.transaction(async (em) => {
      const ref = await em.findOne(SecretRef, { where: { secretRefId, organizationId, migrationState: state, vaultPath }, lock: { mode: 'pessimistic_write' } });
      if (!ref) return false;
      await work(ref, em);
      return true;
    });
  }

  /**
   * The version to bring back, or undefined when the latest one already is the
   * plaintext: the migration died before it wrote, or an earlier rollback wrote
   * but could not reset the row. Rolling back then would replace the value by an
   * older one.
   */
  private async plaintextVersionToRestore(vaultPath: string): Promise<number | undefined> {
    const latest = await this.vaultClient.kvReadVersion(vaultPath);
    const before = latest.version - 1;
    if (before < 1) return undefined;
    // The migration recorded the version it was about to overwrite.
    const recorded = Number.parseInt((await this.vaultClient.kvReadCustomMetadata(vaultPath))[PRE_MIGRATION_VERSION_META_KEY] ?? '', 10);
    if (Number.isInteger(recorded)) return recorded === before ? before : undefined;
    // No record. The latest is the encrypted form of the one before when it is
    // base64 of exactly that length plus a nonce and a tag.
    const previous = await this.vaultClient.kvReadVersion(vaultPath, before);
    const packed = Buffer.from(latest.value, 'base64');
    const encrypted = packed.toString('base64') === latest.value && packed.length === Buffer.byteLength(previous.value, 'utf8') + 12 + 16;
    return encrypted ? before : undefined;
  }

  /**
   * Apply the bounded-retry budget to one loop's candidate rows and return only
   * the ones due for an attempt this tick.
   *
   * Row age is the attempt counter: neither loop writes to the row unless it
   * SUCCEEDS, so a row that keeps failing keeps the `updatedDate` it got stuck
   * with. A row younger than {@link ABANDON_AFTER_MS} is "hot" and attempted
   * every tick as before. Older rows are "cold": reported once at ERROR for the
   * operator, restated once per tick as a standing WARN (a repeated line is what
   * makes a persistent condition alertable — a single line scrolls away), and
   * attempted at most once per {@link COLD_RETRY_INTERVAL_MS}.
   */
  private dueForAttempt(loop: SweepLoop, rows: SecretRef[], now: number): SecretRef[] {
    const due: SecretRef[] = [];
    const coldKeys = new Set<string>();
    let deferred = 0;

    for (const ref of rows) {
      // The audit timestamps live on the EMBEDDED StandardFields
      // (`ref.standardFields.updatedDate`), not on SecretRef directly, and
      // `updatedDate` is optional there. A row without one has no age to judge,
      // so it stays on the full cadence — a missing timestamp must never be the
      // thing that silently freezes a recovery.
      const updatedDate = ref.standardFields?.updatedDate;
      const stuckForMs = updatedDate === undefined ? NaN : now - new Date(updatedDate).getTime();
      if (Number.isNaN(stuckForMs) || stuckForMs < ABANDON_AFTER_MS) {
        due.push(ref);
        continue;
      }

      const key = `${loop}:${ref.secretRefId}`;
      coldKeys.add(key);

      if (!this.coldReported.has(key)) {
        this.coldReported.add(key);
        KFMetrics.vaultMigrationSweepRetryBudgetExhausted.add(1, { loop });
        this.logger.error(
          `MigrationSweeper: ${loop} retry budget exhausted for ref ${ref.secretRefId} (org=${ref.organizationId}) — ` +
            `stuck ${Math.round(stuckForMs / 60000)} min, retrying every ${Math.round(COLD_RETRY_INTERVAL_MS / 60000)} min from now. OPERATOR ATTENTION REQUIRED.`,
          { loop, secretRefId: ref.secretRefId, orgId: ref.organizationId, vaultPath: ref.vaultPath, stuckForMs },
        );
      }

      const last = this.lastColdAttemptAt.get(key);
      if (last !== undefined && now - last < COLD_RETRY_INTERVAL_MS) {
        deferred++;
        continue;
      }
      this.lastColdAttemptAt.set(key, now);
      due.push(ref);
    }

    // Drop bookkeeping for rows this loop no longer returns — recovered, deleted,
    // or (impossible without a clock change) back inside the budget. Keeps both
    // collections bounded by the live past-budget set and lets a row that gets
    // stuck again re-report.
    const prefix = `${loop}:`;
    for (const key of this.lastColdAttemptAt.keys()) {
      if (key.startsWith(prefix) && !coldKeys.has(key)) this.lastColdAttemptAt.delete(key);
    }
    for (const key of this.coldReported) {
      if (key.startsWith(prefix) && !coldKeys.has(key)) this.coldReported.delete(key);
    }

    if (coldKeys.size > 0) {
      this.logger.warn(`MigrationSweeper: ${coldKeys.size} ref(s) past the ${loop} retry budget (${deferred} deferred this tick) — operator attention required`, { loop, pastBudget: coldKeys.size, deferred });
    }

    return due;
  }

  private async rollbackStuckMigrating(cutoff: Date, now: number): Promise<void> {
    const stuck = await this.secretRefRead
      .createQueryBuilder('ref')
      .comment('@cross-org: migration sweeper scans stuck MIGRATING refs across all orgs (spec §8.5)')
      .where('ref.migrationState = :state', { state: SecretRefMigrationStateENUM.MIGRATING })
      .andWhere('ref."updatedDate" < :cutoff', { cutoff })
      .getMany();

    // Gate FIRST, unconditionally: it also prunes bookkeeping for rows this loop
    // no longer returns, and "no longer returns" very often means zero rows.
    const due = this.dueForAttempt('rollback', stuck, now);

    if (stuck.length === 0) {
      return;
    }

    this.logger.log(`MigrationSweeper: found ${stuck.length} stuck MIGRATING ref(s)`);

    for (const ref of due) {
      // SVC-BUG-315: this needs NO K_derived, so there is no gate on the key cache.
      try {
        const done = await this.withLockedRef(ref, SecretRefMigrationStateENUM.MIGRATING, async ({ secretRefId, organizationId, vaultPath }, em) => {
          const version = await this.plaintextVersionToRestore(vaultPath);
          if (version !== undefined) await this.vaultClient.kvRollback(vaultPath, version);
          // Org-scoped (PATTERN-ORGSCOPE), and with the raw-SQL NULL form:
          // TypeORM's update() skips properties whose value is undefined (svc-22-F1).
          await em.update(SecretRef, { secretRefId, organizationId }, { migrationState: SecretRefMigrationStateENUM.PHASE1, wrappedDek: () => 'NULL', kekVersion: () => 'NULL' });
          await em.save(SecretAccessLog, {
            organizationId,
            actorType: SecretAccessActorTypeENUM.SYSTEM,
            actorId: 'migration-sweeper',
            action: SecretAccessActionENUM.MIGRATION_ROLLBACK,
            source: SecretAccessSourceENUM.SVC,
            secretRefId,
            succeeded: true,
          });
        });
        if (!done) continue;

        this.logger.log(`MigrationSweeper: rolled back ref ${ref.secretRefId} (org=${ref.organizationId}) to PHASE1`);
      } catch (err) {
        const errorReason = err instanceof Error ? err.message : 'unknown';
        this.logger.error(`MigrationSweeper: MIGRATION_ROLLBACK failed for ref ${ref.secretRefId} (org=${ref.organizationId}): ${errorReason}`, err);

        try {
          await this.secretAccessLogWrite.save({
            organizationId: ref.organizationId,
            actorType: SecretAccessActorTypeENUM.SYSTEM,
            actorId: 'migration-sweeper',
            action: SecretAccessActionENUM.MIGRATION_ROLLBACK,
            source: SecretAccessSourceENUM.SVC,
            secretRefId: ref.secretRefId,
            succeeded: false,
            errorReason,
          });
        } catch (logErr) {
          this.logger.error(`MigrationSweeper: failed to write audit log for ref ${ref.secretRefId}`, logErr);
        }
        // Continue to next ref — do not let one failure abort the whole sweep.
      }
    }
  }

  /**
   * Spec §8.5 step 3: destroy retained plaintext KV versions for PHASE2 refs
   * whose inline best-effort destroy (migrate step 3g) failed or was cut off
   * by a crash. `pendingKvDestroyVersion` is the durable marker: set in the
   * same UPDATE that commits PHASE2, cleared only once a destroy succeeds.
   * Vault's KV-v2 destroy is idempotent, so re-destroying after a
   * cleared-marker race or an already-destroyed version is safe.
   *
   * No K_derived gate: destroy needs no org key material.
   */
  private async retryPendingPlaintextDestroys(cutoff: Date, now: number): Promise<void> {
    const pending = await this.secretRefRead
      .createQueryBuilder('ref')
      .comment('@cross-org: migration sweeper retries pending plaintext KV destroys across all orgs (spec §8.5 step 3)')
      .where('ref.migrationState = :state', { state: SecretRefMigrationStateENUM.PHASE2 })
      .andWhere('ref."pendingKvDestroyVersion" IS NOT NULL')
      // Younger rows are likely mid-inline-destroy in the migration task —
      // leave them to it and only retry ones that have sat past the threshold.
      .andWhere('ref."updatedDate" < :cutoff', { cutoff })
      .getMany();

    // Gate FIRST — see the sibling loop; the prune is what the zero-row tick needs.
    const due = this.dueForAttempt('destroy', pending, now);

    if (pending.length === 0) {
      return;
    }

    this.logger.log(`MigrationSweeper: found ${pending.length} PHASE2 ref(s) with a pending plaintext KV destroy`);

    for (const ref of due) {
      const retainedVersion = ref.pendingKvDestroyVersion;
      if (retainedVersion == null) {
        continue;
      }

      try {
        const done = await this.withLockedRef(ref, SecretRefMigrationStateENUM.PHASE2, async ({ secretRefId, organizationId, vaultPath, pendingKvDestroyVersion }, em) => {
          if (pendingKvDestroyVersion == null) return;
          // The versions before it are older plaintexts (svc-101-05).
          await this.vaultClient.kvDestroyVersions(
            vaultPath,
            Array.from({ length: pendingKvDestroyVersion }, (_, i) => i + 1),
          );
          await em.update(SecretRef, { secretRefId, organizationId }, { pendingKvDestroyVersion: () => 'NULL' });
          await em.save(SecretAccessLog, {
            organizationId,
            actorType: SecretAccessActorTypeENUM.SYSTEM,
            actorId: 'migration-sweeper',
            action: SecretAccessActionENUM.MIGRATION_DESTROY,
            source: SecretAccessSourceENUM.SVC,
            secretRefId,
            succeeded: true,
          });
        });
        if (!done) continue;

        this.logger.log(`MigrationSweeper: destroyed retained plaintext KV version ${retainedVersion} for ref ${ref.secretRefId} (org=${ref.organizationId})`);
      } catch (err) {
        const errorReason = err instanceof Error ? err.message : 'unknown';
        this.logger.error(`MigrationSweeper: MIGRATION_DESTROY failed for ref ${ref.secretRefId} (org=${ref.organizationId}, version=${retainedVersion}): ${errorReason}`, err);

        try {
          await this.secretAccessLogWrite.save({
            organizationId: ref.organizationId,
            actorType: SecretAccessActorTypeENUM.SYSTEM,
            actorId: 'migration-sweeper',
            action: SecretAccessActionENUM.MIGRATION_DESTROY,
            source: SecretAccessSourceENUM.SVC,
            secretRefId: ref.secretRefId,
            succeeded: false,
            errorReason,
          });
        } catch (logErr) {
          this.logger.error(`MigrationSweeper: failed to write audit log for ref ${ref.secretRefId}`, logErr);
        }
        // Continue to next ref — the marker stays set, retried next tick.
      }
    }
  }
}
