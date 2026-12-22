import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import type { OrganizationVault } from '@kineticflux/shared-dto';
import { VaultClient } from '../../secretRefs/services/vault.client.js';
import { verifyCanary } from '../utils/canary.util.js';
import { decryptToken, openUnderKey, removeTransitLayer, sealUnderKey } from '../utils/envelope.util.js';
import { deriveKDerived } from '../utils/hkdf.util.js';

export interface VaultHandover {
  toKekVersion: number;
  fromCanaryCiphertext: string;
  sealedToken: string | null;
  sealedFromKey: string | null;
  completedAt: Date | null;
}

type SealedHandover = Pick<VaultHandover, 'fromCanaryCiphertext' | 'sealedToken' | 'sealedFromKey'>;

/**
 * The record of an organization's key change (rotate or recover), one per
 * organization, written together with `pendingKekVersion`.
 *
 * WHY IT EXISTS. During a key change some secrets are already under the new key
 * and some still under the old one, and the new token may be known to nobody
 * but the process that generated it. If that process died, the first group was
 * lost. So the new token is stored first, sealed under the OLD key: whoever
 * can prove possession of the old key (its token or its recovery shares) can
 * finish what was started, on any instance. The old key is also sealed under
 * the NEW one, so that the holder of the new token or shares can finish too.
 * Both need Transit as well, like every secret does.
 *
 * HOW LONG IT LIVES. Until the change is complete and somebody has shown that
 * they have the new token. A caller who sent the new token has shown it
 * already. A caller for whom it was generated has not: the answer may have been
 * lost, so until the new token is used for the first time the same request
 * returns the same token again.
 */
@Injectable()
export class VaultHandoverService {
  private readonly logger = new Logger(VaultHandoverService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly vault: VaultClient,
  ) {}

  async find(organizationId: string): Promise<VaultHandover | undefined> {
    const rows: VaultHandover[] = await this.dataSource.query(`SELECT "toKekVersion", "fromCanaryCiphertext", "sealedToken", "sealedFromKey", "completedAt" FROM "organization_vault_handovers" WHERE "organizationId" = $1`, [organizationId]);
    return rows[0];
  }

  /** Call after Transit was rotated: the parts must outlive the retirement of the versions before. */
  async seal(orgVault: OrganizationVault, kFrom: Buffer, newToken: string, kNew: Buffer): Promise<SealedHandover> {
    return {
      fromCanaryCiphertext: orgVault.canaryCiphertext!,
      sealedToken: await sealUnderKey(this.vault, orgVault.transitKeyName, Buffer.from(newToken, 'utf8'), kFrom),
      sealedFromKey: await sealUnderKey(this.vault, orgVault.transitKeyName, kFrom, kNew),
    };
  }

  /** Replaces the record of an earlier change, which the holder of the current key has thereby acknowledged or given up. */
  async record(em: EntityManager, organizationId: string, toKekVersion: number, sealed: SealedHandover): Promise<void> {
    await em.query(
      `INSERT INTO "organization_vault_handovers" ("organizationId", "toKekVersion", "fromCanaryCiphertext", "sealedToken", "sealedFromKey") VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT ("organizationId") DO UPDATE SET "toKekVersion" = EXCLUDED."toKekVersion", "fromCanaryCiphertext" = EXCLUDED."fromCanaryCiphertext",
         "sealedToken" = EXCLUDED."sealedToken", "sealedFromKey" = EXCLUDED."sealedFromKey", "createdAt" = now(), "completedAt" = NULL, "retiredAt" = NULL`,
      [organizationId, toKekVersion, sealed.fromCanaryCiphertext, sealed.sealedToken, sealed.sealedFromKey],
    );
  }

  /** The change is done. `acknowledged`: the caller has the new token, so nothing is kept to return it again. */
  async complete(em: EntityManager, orgVault: OrganizationVault, toKekVersion: number, acknowledged: boolean): Promise<void> {
    // A change that began before this table existed has no row yet. It needs one for {@link settle}.
    await em.query(
      `INSERT INTO "organization_vault_handovers" ("organizationId", "toKekVersion", "fromCanaryCiphertext", "completedAt") VALUES ($1, $2, $3, now())
       ON CONFLICT ("organizationId") DO UPDATE SET "toKekVersion" = EXCLUDED."toKekVersion", "completedAt" = now(), "retiredAt" = NULL`,
      [orgVault.organizationId, toKekVersion, orgVault.canaryCiphertext],
    );
    if (acknowledged) await this.forgetSealedParts(em, orgVault.organizationId, toKekVersion);
  }

  async discard(em: EntityManager, organizationId: string): Promise<void> {
    await em.query(`DELETE FROM "organization_vault_handovers" WHERE "organizationId" = $1`, [organizationId]);
  }

  /** Somebody has just shown the token of `kekVersion`. */
  async acknowledge(organizationId: string, kekVersion: number): Promise<void> {
    try {
      await this.forgetSealedParts(this.dataSource, organizationId, kekVersion);
      await this.deleteFinished(organizationId);
    } catch (err) {
      this.logger.warn(`could not close the handover of org ${organizationId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** The new token, for the holder of the old key. */
  async openToken(orgVault: OrganizationVault, handover: VaultHandover, kFrom: Buffer): Promise<string | undefined> {
    if (!handover.sealedToken) return undefined;
    const opened = await this.open(orgVault, handover.sealedToken, kFrom);
    const token = opened?.toString('utf8');
    opened?.fill(0);
    return token;
  }

  /** The old key, for the holder of the new one. */
  async openFromKey(orgVault: OrganizationVault, handover: VaultHandover, kNew: Buffer): Promise<Buffer | undefined> {
    const key = handover.sealedFromKey ? await this.open(orgVault, handover.sealedFromKey, kNew) : undefined;
    if (key && verifyCanary(handover.fromCanaryCiphertext, orgVault.canaryExpected, key)) return key;
    key?.fill(0);
    return undefined;
  }

  /** The key a change in progress is moving to, for reading the secrets that are already there. The caller owns the result. */
  async pendingKey(orgVault: OrganizationVault, kFrom: Buffer): Promise<Buffer | undefined> {
    const handover = await this.find(orgVault.organizationId);
    if (!handover || !orgVault.pendingCanaryCiphertext || handover.toKekVersion !== orgVault.pendingKekVersion) return undefined;
    const token = await this.openToken(orgVault, handover, kFrom);
    if (token === undefined) return undefined;
    const key = deriveKDerived(token, orgVault.organizationId);
    if (verifyCanary(orgVault.pendingCanaryCiphertext, orgVault.canaryExpected, key)) return key;
    key.fill(0);
    return undefined;
  }

  /**
   * Stop Transit from decrypting with the KEK versions that no secret uses any
   * more. Only after the change is committed: before that they are still needed.
   * Repeated by {@link sweep} until it works.
   */
  async settle(organizationId: string): Promise<void> {
    const rows: Array<{ toKekVersion: number; transitKeyName: string }> = await this.dataSource.query(
      `SELECT h."toKekVersion", v."transitKeyName" FROM "organization_vault_handovers" h JOIN "organization_vaults" v ON v."organizationId" = h."organizationId"
        WHERE h."organizationId" = $1 AND h."completedAt" IS NOT NULL AND h."retiredAt" IS NULL AND v."kekVersion" >= h."toKekVersion"`,
      [organizationId],
    );
    if (rows.length === 0) return;
    await this.vault.transitConfigKey(rows[0].transitKeyName, { minDecryptionVersion: rows[0].toKekVersion });
    await this.dataSource.query(`UPDATE "organization_vault_handovers" SET "retiredAt" = now() WHERE "organizationId" = $1 AND "toKekVersion" = $2 AND "completedAt" IS NOT NULL`, [organizationId, rows[0].toKekVersion]);
    await this.deleteFinished(organizationId);
  }

  async sweep(): Promise<void> {
    const due: Array<{ organizationId: string }> = await this.dataSource.query(`SELECT "organizationId" FROM "organization_vault_handovers" WHERE "completedAt" < now() - interval '1 minute' AND "retiredAt" IS NULL LIMIT 200`);
    for (const { organizationId } of due) {
      await this.settle(organizationId).catch((err: unknown) => this.logger.warn(`could not retire the old KEK versions of org ${organizationId}: ${err instanceof Error ? err.message : String(err)}`));
    }
  }

  private async open(orgVault: OrganizationVault, sealed: string, key: Buffer): Promise<Buffer | undefined> {
    const inner = await removeTransitLayer(this.vault, orgVault.transitKeyName, sealed, await decryptToken(this.vault, orgVault.organizationId));
    try {
      return openUnderKey(inner, key);
    } catch {
      return undefined;
    }
  }

  private async forgetSealedParts(em: Pick<EntityManager, 'query'>, organizationId: string, toKekVersion: number): Promise<void> {
    await em.query(`UPDATE "organization_vault_handovers" SET "sealedToken" = NULL, "sealedFromKey" = NULL WHERE "organizationId" = $1 AND "toKekVersion" = $2 AND "completedAt" IS NOT NULL`, [organizationId, toKekVersion]);
  }

  private async deleteFinished(organizationId: string): Promise<void> {
    await this.dataSource.query(`DELETE FROM "organization_vault_handovers" WHERE "organizationId" = $1 AND "retiredAt" IS NOT NULL AND "sealedToken" IS NULL`, [organizationId]);
  }
}
