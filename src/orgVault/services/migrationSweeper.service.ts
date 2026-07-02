import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Cron } from '@nestjs/schedule';
import { SecretRef, SecretAccessLog } from '@kineticflux/shared-dto';
import { SecretAccessActionENUM, SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto/secrets/secretAccessLog.enum';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/enums/secretRefMigrationState.enum';
import { VaultClient } from '../../secretRefs/services/vault.client.js';
import { KDerivedCacheService } from './kDerivedCache.service.js';
import { PRE_MIGRATION_VERSION_META_KEY } from './orgVault.service.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';

const LOCK_NAME = 'cron:orgvault-migration-sweeper';
const LOCK_TTL_MS = 4 * 60 * 1000; // 4 min — sweep runs every 5 min, generously above expected duration

/**
 * MigrationSweeperService
 *
 * Runs every 5 minutes to detect SecretRef rows that became stuck in the
 * MIGRATING state (i.e. updatedAt is older than STALE_THRESHOLD_MS). This
 * can happen when the migrate RPC crashed mid-flight after writing the new
 * Vault KV version but before committing the DB update.
 *
 * Recovery strategy (spec §8.5):
 *  1. If K_derived is cached for the org → roll Vault KV back to the
 *     previous version, reset the row to PHASE1, and write a
 *     MIGRATION_ROLLBACK audit-log entry.
 *  2. If K_derived is NOT cached → skip this tick; log a warning so that
 *     ops can see the stuck ref. The sweep retries on the next cron tick.
 *
 * Cron infrastructure: uses @nestjs/schedule (@Cron decorator). ScheduleModule
 * is already registered in app.module.ts — no additional wiring needed here.
 *
 * Note on PHASE2 destroy-retry: best-effort cleanup of dangling KV versions
 * for PHASE2 refs is deferred to a follow-up task (see case 4 in the spec
 * tests). The current sweeper focuses on the load-bearing MIGRATING rollback.
 */
@Injectable()
export class MigrationSweeperService {
  private readonly logger = new Logger(MigrationSweeperService.name);

  /** A MIGRATING row older than 2 minutes is considered stuck. */
  private static readonly STALE_THRESHOLD_MS = 2 * 60 * 1000;

  constructor(
    @InjectRepository(SecretRef, 'read')
    private readonly secretRefRead: Repository<SecretRef>,
    @InjectRepository(SecretRef)
    private readonly secretRefWrite: Repository<SecretRef>,
    @InjectRepository(SecretAccessLog)
    private readonly secretAccessLogWrite: Repository<SecretAccessLog>,
    private readonly kDerivedCache: KDerivedCacheService,
    private readonly vaultClient: VaultClient,
    private readonly leaderLock: RedisLeaderLockService,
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
    const cutoff = new Date(Date.now() - MigrationSweeperService.STALE_THRESHOLD_MS);

    const stuck = await this.secretRefRead
      .createQueryBuilder('ref')
      .comment('@cross-org: migration sweeper scans stuck MIGRATING refs across all orgs (spec §8.5)')
      .where('ref.migrationState = :state', { state: SecretRefMigrationStateENUM.MIGRATING })
      .andWhere('ref."updatedDate" < :cutoff', { cutoff })
      .getMany();

    if (stuck.length === 0) {
      return;
    }

    this.logger.log(`MigrationSweeper: found ${stuck.length} stuck MIGRATING ref(s)`);

    for (const ref of stuck) {
      const orgKDerived = this.kDerivedCache.getForKekVersion(ref.organizationId, ref.kekVersion ?? 1);

      if (!orgKDerived) {
        this.logger.warn(`Stuck MIGRATING ref ${ref.secretRefId} for org ${ref.organizationId} — ` + `K_derived not cached (kekVersion=${ref.kekVersion ?? 1}), retrying next tick`);
        continue;
      }

      try {
        // Prefer the pre-migration version the migration task durably recorded in
        // Vault custom_metadata BEFORE it overwrote the path. That is the EXACT
        // version to restore; falling back to `latest - 1` (the historical guess)
        // only for legacy rows stuck before this metadata was written. The guess
        // is wrong whenever the version count drifted (e.g. a concurrent write).
        const customMetadata = await this.vaultClient.kvReadCustomMetadata(ref.vaultPath);
        const recordedRaw = customMetadata[PRE_MIGRATION_VERSION_META_KEY];
        const recorded = recordedRaw !== undefined ? Number.parseInt(recordedRaw, 10) : NaN;

        let prevVersion: number;
        if (Number.isInteger(recorded) && recorded >= 1) {
          prevVersion = recorded;
        } else {
          // Discover the latest Vault KV version for this path. The migration
          // wrote a new version; prevVersion = latest - 1 is the pre-migration
          // ciphertext that we want to restore as the current version.
          const latest = await this.vaultClient.kvReadVersion(ref.vaultPath);
          prevVersion = latest.version - 1;
        }

        if (prevVersion >= 1) {
          await this.vaultClient.kvRollback(ref.vaultPath, prevVersion);
        }
        // If prevVersion < 1 (i.e. the migration wrote the very first version),
        // there is nothing meaningful to roll back to; skip the Vault write but
        // still reset the DB row so the next migrate attempt starts clean.

        // Org-scope the recovery UPDATE (PATTERN-ORGSCOPE): even though
        // secretRefId is a unique PK, a tenant-scoped mutation must carry the
        // organizationId predicate so it can never touch another org's row, and
        // the missing-org-filter guard rejects PK-only writes on tenant tables.
        // Use the raw-SQL NULL form, not `undefined`.  TypeORM's update()
        // SKIPS properties whose value is undefined — they are not emitted into
        // the SET clause — so the columns would stay populated with stale
        // MIGRATING-era values even after the state is reset to PHASE1.
        // The orgVault.service.ts migrate-path rollback (orgVault.service.ts
        // ~1619-1621) uses the same pattern as the correct reference (svc-22-F1).
        await this.secretRefWrite.update(
          { secretRefId: ref.secretRefId, organizationId: ref.organizationId },
          {
            migrationState: SecretRefMigrationStateENUM.PHASE1,
            wrappedDek: () => 'NULL',
            kekVersion: () => 'NULL',
          },
        );

        await this.secretAccessLogWrite.save({
          organizationId: ref.organizationId,
          actorType: SecretAccessActorTypeENUM.SYSTEM,
          actorId: 'migration-sweeper',
          action: SecretAccessActionENUM.MIGRATION_ROLLBACK,
          source: SecretAccessSourceENUM.SVC,
          secretRefId: ref.secretRefId,
          succeeded: true,
        });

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
}
