import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { SecretAccessActorTypeENUM, SecretAccessLog, SecretAccessSourceENUM, uuidv7 } from '@kineticflux/shared-dto';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { accessLogRow, SecretAccessLogService, type SecretAccessLogEntry } from './secretAccessLog.service.js';
import { VaultClient, VaultUnavailableException } from './vault.client.js';

/** How long a reserved path may stay unused. Long enough for any write to have claimed it. Not needed for safety, see {@link SecretValuePurgeService}. */
const UNUSED_AFTER = '10 minutes';

/**
 * How long something that a change has replaced, a value of a secret or a version
 * of the organization's KEK, is kept before it is destroyed (svc-919-05). A
 * database of before the change needs it: a replica that lags at a failover, or a
 * restored backup. So this is how old a backup may be. `destroy-old-data` does
 * not wait for it.
 */
export const VAULT_OLD_DATA_KEEP_MS = requirePosIntEnv('VAULT_OLD_DATA_KEEP_MS', process.env['VAULT_OLD_DATA_KEEP_MS'], 7 * 24 * 60 * 60 * 1000, 0);

/** Values that no secret uses any more and that still exist in Vault. */
export interface OldValues {
  values: number;
  /** How many of them are not encrypted: from before the migration to an organization vault. */
  plaintextValues: number;
  /** When the last of them is due. */
  destroyedBy: Date | null;
}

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
 *    Its value is destroyed after {@link VAULT_OLD_DATA_KEEP_MS}.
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
    private readonly accessLog: SecretAccessLogService,
  ) {}

  /** A new path to write one value to. Without the `secret/data/` prefix, which VaultClient adds. */
  async reserve(organizationId: string): Promise<string> {
    const vaultPath = `orgs/${organizationId}/${uuidv7()}`;
    await this.dataSource.query(`INSERT INTO "secret_value_purges" ("vaultPath", "organizationId", "wasInUse", "destroyAfter") VALUES ($1, $2, false, now() + interval '${UNUSED_AFTER}')`, [vaultPath, organizationId]);
    return vaultPath;
  }

  /** False when the path has been destroyed already: write the value again to another one. */
  async claim(em: EntityManager, organizationId: string, vaultPath: string): Promise<boolean> {
    const rows: Array<{ n: number }> = await em.query(`WITH d AS (DELETE FROM "secret_value_purges" WHERE "vaultPath" = $1 AND "organizationId" = $2 RETURNING 1) SELECT count(*)::int AS n FROM d`, [vaultPath, organizationId]);
    return rows[0].n === 1;
  }

  /**
   * Nothing will use the values that were written to these reserved paths. Usually
   * they are still listed. But if the writer was held up for longer than
   * {@link UNUSED_AFTER}, the entry is gone and the value came after, so that
   * nobody else knows of it (svc-925-06). Never throws. Also right when a secret
   * does use one of them, because the answer to a commit was lost: purge looks.
   */
  async abandon(organizationId: string, vaultPaths: string[]): Promise<void> {
    if (vaultPaths.length === 0) return;
    try {
      await this.dataSource.query(`INSERT INTO "secret_value_purges" ("vaultPath", "organizationId", "wasInUse", "destroyAfter") SELECT p, $1, false, now() + interval '${UNUSED_AFTER}' FROM unnest($2::text[]) p ON CONFLICT DO NOTHING`, [
        organizationId,
        vaultPaths,
      ]);
    } catch (err) {
      this.logger.warn(`could not list unused secret values of org ${organizationId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Before a secret is moved to another path in this transaction. The database
   * refuses that from anybody who does not say so (svc-921-01): see the migration
   * that creates the list.
   */
  async allowMove(em: EntityManager, organizationId: string): Promise<void> {
    await em.query(`SELECT set_config('kf.secret_value_move', $1, true)`, [organizationId]);
  }

  async discard(em: EntityManager, organizationId: string, vaultPath: string, plaintext: boolean): Promise<void> {
    await em.query(
      `INSERT INTO "secret_value_purges" ("vaultPath", "organizationId", "plaintext", "destroyAfter") VALUES ($1, $2, $3, now() + $4 * interval '1 millisecond')
       ON CONFLICT ("vaultPath") DO UPDATE SET "wasInUse" = true, "plaintext" = EXCLUDED."plaintext", "destroyAfter" = EXCLUDED."destroyAfter"`,
      [vaultPath, organizationId, plaintext, VAULT_OLD_DATA_KEEP_MS],
    );
  }

  /**
   * Destroy the value at a listed path now, all versions of it. A failure is left
   * to {@link sweep}. The audit entries go through the connection that holds the
   * entry, or come after it: a second one would have to come from the same pool,
   * and some of these at once would wait for each other (svc-101-03).
   */
  async purge(organizationId: string, vaultPath: string): Promise<'done' | 'failed' | 'vault is down'> {
    const accesses: SecretAccessLogEntry[] = [];
    try {
      await this.dataSource.transaction(async (em) => {
        const entry: unknown[] = await em.query(`SELECT 1 FROM "secret_value_purges" WHERE "vaultPath" = $1 AND "organizationId" = $2 FOR UPDATE SKIP LOCKED`, [vaultPath, organizationId]);
        if (entry.length === 0) return;
        const inUse: unknown[] = await em.query(`SELECT 1 FROM "secret_refs" WHERE "organizationId" = $1 AND "vaultPath" = $2`, [organizationId, vaultPath]);
        if (inUse.length === 0) {
          await this.vault.kvDeleteMetadata(vaultPath, { organizationId, actorType: SecretAccessActorTypeENUM.SYSTEM, actorId: 'secret-value-purge', source: SecretAccessSourceENUM.SVC }, (access) => void accesses.push(access));
          await em.insert(SecretAccessLog, (await this.withoutMissingOrganization(em, accesses)).map(accessLogRow));
        }
        await em.query(`DELETE FROM "secret_value_purges" WHERE "vaultPath" = $1 AND "organizationId" = $2`, [vaultPath, organizationId]);
      });
      return 'done';
    } catch (err) {
      this.logger.warn(`could not destroy an unused secret value of org ${organizationId} (will be retried): ${err instanceof Error ? err.message : String(err)}`);
      // They were rolled back, or never written.
      for (const access of await this.withoutMissingOrganization(this.dataSource, accesses).catch(() => accesses)) await this.accessLog.record(access);
      return err instanceof VaultUnavailableException ? 'vault is down' : 'failed';
    }
  }

  /** An organization that has been deleted cannot be named in the audit log, and its values are destroyed all the same (svc-944-06). The entry says which one it was. */
  private async withoutMissingOrganization(m: Pick<EntityManager, 'query'>, accesses: SecretAccessLogEntry[]): Promise<SecretAccessLogEntry[]> {
    const organizationId = accesses[0]?.organizationId;
    if (!organizationId) return accesses;
    const found: unknown[] = await m.query(`SELECT 1 FROM "organizations" WHERE "organizationId" = $1`, [organizationId]);
    if (found.length > 0) return accesses;
    return accesses.map((access) => ({ ...access, organizationId: null, errorReason: [`organization ${organizationId} is deleted`, access.errorReason].filter(Boolean).join(': ') }));
  }

  async oldValues(organizationId: string): Promise<OldValues> {
    const [found]: OldValues[] = await this.dataSource.query(
      `SELECT count(*)::int AS "values", (count(*) FILTER (WHERE "plaintext"))::int AS "plaintextValues", max("destroyAfter") AS "destroyedBy" FROM "secret_value_purges" WHERE "organizationId" = $1 AND "wasInUse"`,
      [organizationId],
    );
    return found;
  }

  /** All that the organization has replaced is due now. */
  async stopKeeping(em: EntityManager, organizationId: string): Promise<void> {
    await em.query(`UPDATE "secret_value_purges" SET "destroyAfter" = now() WHERE "organizationId" = $1 AND "wasInUse" AND "destroyAfter" > now()`, [organizationId]);
  }

  /** Destroy what is due, of one organization or of all, until `deadline` at the latest. What fails does not hold up the rest (svc-925-04). */
  async sweep(organizationId?: string, deadline = Infinity): Promise<void> {
    const due: Array<{ organizationId: string; vaultPath: string }> = await this.dataSource.query(
      `SELECT "organizationId", "vaultPath" FROM "secret_value_purges" WHERE "destroyAfter" <= now() AND ($1::uuid IS NULL OR "organizationId" = $1) ORDER BY random() LIMIT 500`,
      [organizationId ?? null],
    );
    for (const { organizationId, vaultPath } of due) {
      if (Date.now() > deadline) return;
      if ((await this.purge(organizationId, vaultPath)) === 'vault is down') return;
    }
  }
}
