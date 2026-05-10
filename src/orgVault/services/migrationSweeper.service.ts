import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Cron } from '@nestjs/schedule';
import { SecretRef, SecretAccessLog } from '@kineticflux/shared-dto';
import {
  SecretAccessActionENUM,
  SecretAccessActorTypeENUM,
  SecretAccessSourceENUM,
} from '@kineticflux/shared-dto/dist/secrets/secretAccessLog.entity';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/dist/shared/enums/secretRefMigrationState.enum';
import { VaultClient } from '../../secretRefs/services/vault.client';
import { KDerivedCacheService } from './kDerivedCache.service';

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
  ) {}

  @Cron('*/5 * * * *')
  async sweep(): Promise<void> {
    const cutoff = new Date(Date.now() - MigrationSweeperService.STALE_THRESHOLD_MS);

    const stuck = await this.secretRefRead
      .createQueryBuilder('ref')
      .where('ref.migrationState = :state', { state: SecretRefMigrationStateENUM.MIGRATING })
      .andWhere('ref."updatedAt" < :cutoff', { cutoff })
      .getMany();

    if (stuck.length === 0) {
      return;
    }

    this.logger.log(`MigrationSweeper: found ${stuck.length} stuck MIGRATING ref(s)`);

    for (const ref of stuck) {
      const orgKDerived = this.kDerivedCache.getForKekVersion(
        ref.organizationId,
        ref.kekVersion ?? 1,
      );

      if (!orgKDerived) {
        this.logger.warn(
          `Stuck MIGRATING ref ${ref.secretRefId} for org ${ref.organizationId} — ` +
            `K_derived not cached (kekVersion=${ref.kekVersion ?? 1}), retrying next tick`,
        );
        continue;
      }

      try {
        // Discover the latest Vault KV version for this path. The migration
        // wrote a new version; prevVersion = latest - 1 is the pre-migration
        // ciphertext that we want to restore as the current version.
        const latest = await this.vaultClient.kvReadVersion(ref.vaultPath);
        const prevVersion = latest.version - 1;

        if (prevVersion >= 1) {
          await this.vaultClient.kvRollback(ref.vaultPath, prevVersion);
        }
        // If prevVersion < 1 (i.e. the migration wrote the very first version),
        // there is nothing meaningful to roll back to; skip the Vault write but
        // still reset the DB row so the next migrate attempt starts clean.

        await this.secretRefWrite.update(
          { secretRefId: ref.secretRefId },
          {
            migrationState: SecretRefMigrationStateENUM.PHASE1,
            wrappedDek: undefined,
            kekVersion: undefined,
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

        this.logger.log(
          `MigrationSweeper: rolled back ref ${ref.secretRefId} (org=${ref.organizationId}) to PHASE1`,
        );
      } catch (err) {
        const errorReason = err instanceof Error ? err.message : 'unknown';
        this.logger.error(
          `MigrationSweeper: MIGRATION_ROLLBACK failed for ref ${ref.secretRefId} (org=${ref.organizationId}): ${errorReason}`,
          err,
        );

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
          this.logger.error(
            `MigrationSweeper: failed to write audit log for ref ${ref.secretRefId}`,
            logErr,
          );
        }
        // Continue to next ref — do not let one failure abort the whole sweep.
      }
    }
  }
}
