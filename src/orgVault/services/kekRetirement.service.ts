import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { VAULT_OLD_DATA_KEEP_MS } from '../../secretRefs/services/secretValuePurge.service.js';
import { VaultClient, VaultUnavailableException } from '../../secretRefs/services/vault.client.js';

/**
 * Stops Transit from decrypting with the versions of an organization's KEK that
 * a key change has replaced. Until then, whoever has the token of before the
 * change, a database of before it and access to Vault can still read the
 * secrets; that is also what makes such a database, a backup or a replica that
 * lagged at a failover, usable (svc-919-05). So it happens after
 * {@link VAULT_OLD_DATA_KEEP_MS}, or at once on demand.
 *
 * `organization_vault_kek_retirements` has a row for each change: from
 * `destroyAfter` on, no version below `kekVersion` may decrypt. Vault cannot
 * raise its limit only: a request that was held up can lower it again
 * (svc-919-09). So the last row of an organization stays, and is compared with
 * Vault once a day.
 */
@Injectable()
export class KekRetirementService {
  private readonly logger = new Logger(KekRetirementService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly vault: VaultClient,
  ) {}

  /** In the transaction that ends the change to `kekVersion`. */
  async record(em: EntityManager, organizationId: string, kekVersion: number): Promise<void> {
    await em.query(`INSERT INTO "organization_vault_kek_retirements" ("organizationId", "kekVersion", "destroyAfter") VALUES ($1, $2, now() + $3 * interval '1 millisecond') ON CONFLICT DO NOTHING`, [organizationId, kekVersion, VAULT_OLD_DATA_KEEP_MS]);
  }

  /** When the last version that a change has replaced is due. Null when Vault refuses all of them. */
  async oldKeyUsableUntil(organizationId: string): Promise<Date | null> {
    const [{ until }]: Array<{ until: Date | null }> = await this.dataSource.query(`SELECT max("destroyAfter") AS "until" FROM "organization_vault_kek_retirements" WHERE "organizationId" = $1 AND "checkedAt" IS NULL`, [organizationId]);
    return until;
  }

  /** All versions that the organization has replaced are due now. */
  async stopKeeping(em: EntityManager, organizationId: string): Promise<void> {
    await em.query(`UPDATE "organization_vault_kek_retirements" SET "destroyAfter" = now() WHERE "organizationId" = $1 AND "destroyAfter" > now()`, [organizationId]);
  }

  /**
   * Do what is due, for one organization or for all. A failure is left to the next
   * time and does not hold up the others (svc-925-04), whatever their number: they
   * come in another order each time. The key of a STRANDED vault is gone already.
   */
  async sweep(organizationId?: string): Promise<void> {
    const due: Array<{ organizationId: string }> = await this.dataSource.query(
      `SELECT k."organizationId" FROM "organization_vault_kek_retirements" k JOIN "organization_vaults" v ON v."organizationId" = k."organizationId" AND v."status" <> 'STRANDED'
        WHERE k."destroyAfter" <= now() AND (k."checkedAt" IS NULL OR k."checkedAt" <= now() - interval '1 day') AND ($1::uuid IS NULL OR k."organizationId" = $1)
        GROUP BY k."organizationId" ORDER BY random() LIMIT 200`,
      [organizationId ?? null],
    );
    for (const { organizationId } of due) {
      try {
        await this.retire(organizationId);
      } catch (err) {
        this.logger.warn(`could not retire the old KEK versions of org ${organizationId} (will be retried): ${err instanceof Error ? err.message : String(err)}`);
        if (err instanceof VaultUnavailableException) return;
      }
    }
  }

  private async retire(organizationId: string): Promise<void> {
    await this.dataSource.transaction(async (em) => {
      // One server at a time, as long as its database session lives.
      const rows: Array<{ kekVersion: number }> = await em.query(`SELECT "kekVersion" FROM "organization_vault_kek_retirements" WHERE "organizationId" = $1 AND "destroyAfter" <= now() ORDER BY "kekVersion" DESC FOR UPDATE SKIP LOCKED`, [organizationId]);
      if (rows.length === 0) return;
      // Never above a version that something uses, whatever the rows say: they may be from another state of the database.
      const [used]: Array<{ transitKeyName: string; kekVersion: number }> = await em.query(
        `SELECT v."transitKeyName", LEAST(v."kekVersion", (SELECT min(r."kekVersion") FROM "secret_refs" r WHERE r."organizationId" = v."organizationId" AND r."migrationState" = 'PHASE2')) AS "kekVersion"
           FROM "organization_vaults" v WHERE v."organizationId" = $1`,
        [organizationId],
      );
      if (!used) return;
      const [{ kekVersion }] = rows;
      const target = Math.min(kekVersion, used.kekVersion);
      if ((await this.vault.transitReadMinDecryptionVersion(used.transitKeyName)) < target) await this.vault.transitConfigKey(used.transitKeyName, { minDecryptionVersion: target });
      if (target < kekVersion) return;
      await em.query(`DELETE FROM "organization_vault_kek_retirements" WHERE "organizationId" = $1 AND "kekVersion" < $2`, [organizationId, kekVersion]);
      await em.query(`UPDATE "organization_vault_kek_retirements" SET "checkedAt" = clock_timestamp() WHERE "organizationId" = $1 AND "kekVersion" = $2`, [organizationId, kekVersion]);
    });
  }
}
