import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { SecretAccessActorTypeENUM, SecretAccessSourceENUM, uuidv7 } from '@kineticflux/shared-dto';
import { VaultClient } from './vault.client.js';

/** Long enough for any write to have claimed its path. Not needed for safety, see {@link SecretValuePurgeService}. */
const PURGE_AFTER = '10 minutes';

/**
 * Where the values of secrets are stored in Vault KV, and when they are destroyed.
 *
 * A path holds one value and is never written again. A new value goes to a new
 * path, and one database transaction moves the secret to it. So a write that
 * fails or whose process dies has changed nothing, and no order of events can
 * overwrite the last copy that can still be decrypted (svc-076-03, svc-077-03).
 *
 * `secret_value_purges` lists the paths that no secret uses:
 *  - {@link reserve} lists a new path before anything is written to it. The
 *    transaction that gives the path to a secret takes it off with {@link claim}.
 *    A write that never gets that far leaves nothing behind.
 *  - {@link discard} lists the path a secret has left, in the same transaction.
 *
 * Only {@link purge} destroys values. It holds the row lock on the entry, which
 * `claim` needs too: either the secret has the path and there is no entry, or
 * the entry is gone and the claim fails.
 */
@Injectable()
export class SecretValuePurgeService {
  private readonly logger = new Logger(SecretValuePurgeService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly vault: VaultClient,
  ) {}

  /** A new path to write one value to. Without the `secret/data/` prefix, which VaultClient adds. */
  async reserve(organizationId: string): Promise<string> {
    const vaultPath = `orgs/${organizationId}/${uuidv7()}`;
    await this.discard(this.dataSource, organizationId, vaultPath);
    return vaultPath;
  }

  /** False when the path has been destroyed already: write the value again to another one. */
  async claim(em: EntityManager, organizationId: string, vaultPath: string): Promise<boolean> {
    const rows: Array<{ n: number }> = await em.query(`WITH d AS (DELETE FROM "secret_value_purges" WHERE "vaultPath" = $1 AND "organizationId" = $2 RETURNING 1) SELECT count(*)::int AS n FROM d`, [vaultPath, organizationId]);
    return rows[0].n === 1;
  }

  async discard(em: Pick<EntityManager, 'query'>, organizationId: string, vaultPath: string): Promise<void> {
    await em.query(`INSERT INTO "secret_value_purges" ("vaultPath", "organizationId") VALUES ($1, $2) ON CONFLICT DO NOTHING`, [vaultPath, organizationId]);
  }

  /** Destroy the value at a listed path, all versions of it. A failure is left to {@link sweep}. */
  async purge(organizationId: string, vaultPath: string): Promise<boolean> {
    try {
      await this.dataSource.transaction(async (em) => {
        const entry: unknown[] = await em.query(`SELECT 1 FROM "secret_value_purges" WHERE "vaultPath" = $1 AND "organizationId" = $2 FOR UPDATE SKIP LOCKED`, [vaultPath, organizationId]);
        if (entry.length === 0) return;
        const inUse: unknown[] = await em.query(`SELECT 1 FROM "secret_refs" WHERE "organizationId" = $1 AND "vaultPath" = $2`, [organizationId, vaultPath]);
        if (inUse.length === 0) await this.vault.kvDeleteMetadata(vaultPath, { organizationId, actorType: SecretAccessActorTypeENUM.SYSTEM, actorId: 'secret-value-purge', source: SecretAccessSourceENUM.SVC });
        await em.query(`DELETE FROM "secret_value_purges" WHERE "vaultPath" = $1 AND "organizationId" = $2`, [vaultPath, organizationId]);
      });
      return true;
    } catch (err) {
      this.logger.warn(`could not destroy an unused secret value of org ${organizationId} (will be retried): ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  async sweep(): Promise<void> {
    const due: Array<{ organizationId: string; vaultPath: string }> = await this.dataSource.query(`SELECT "organizationId", "vaultPath" FROM "secret_value_purges" WHERE "createdAt" < now() - interval '${PURGE_AFTER}' ORDER BY "createdAt" LIMIT 500`);
    let failures = 0;
    for (const { organizationId, vaultPath } of due) {
      if (!(await this.purge(organizationId, vaultPath)) && ++failures === 5) return; // Vault or Postgres is down: next time
    }
  }
}
