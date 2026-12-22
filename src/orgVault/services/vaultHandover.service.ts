import { createHash } from 'node:crypto';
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

/**
 * Who may be given the new token again, if the answer that had it was lost
 * (ruling D52): the holder of the old token, for a change that was made with a
 * token, and after a recovery only somebody with the very shares that were used.
 * The key of the shares and that of the old token are the same, so whoever has
 * the token could make other shares.
 */
export type ReturnTo = 'token' | `shares:${string}`;
export function returnToShares(shares: readonly string[]): ReturnTo {
  const hash = createHash('sha256').update('kf-recovery-shares');
  for (const share of shares.map((s) => Buffer.from(s, 'base64').toString('base64')).sort()) hash.update(`:${share}`);
  return `shares:${hash.digest('hex')}`;
}

/** By the clock of the database (ruling D52). */
const RETURN_FOR = '10 minutes';

/** The key a change leads to. */
export interface KeyVersion {
  kekVersion: number;
  canaryCiphertext: string;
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
 * HOW LONG IT LIVES. Until the change is complete, if the caller sent the new
 * token. A caller for whom it was generated may not have got the answer, so the
 * same request returns the same token again (see {@link ReturnTo}), but only for
 * ten minutes, and never once the new token was used: the key may have been
 * changed because the old one had leaked (svc-919-01).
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

  /**
   * Replaces the record of an earlier change, which the holder of the current key
   * has thereby acknowledged or given up. Before the vault row: the database
   * refuses a change of the key that has no record.
   */
  async record(em: EntityManager, organizationId: string, to: KeyVersion, sealed: SealedHandover): Promise<void> {
    await em.query(
      `INSERT INTO "organization_vault_handovers" ("organizationId", "toKekVersion", "toCanaryCiphertext", "fromCanaryCiphertext", "sealedToken", "sealedFromKey") VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT ("organizationId") DO UPDATE SET "toKekVersion" = EXCLUDED."toKekVersion", "toCanaryCiphertext" = EXCLUDED."toCanaryCiphertext", "fromCanaryCiphertext" = EXCLUDED."fromCanaryCiphertext",
         "sealedToken" = EXCLUDED."sealedToken", "sealedFromKey" = EXCLUDED."sealedFromKey", "returnTo" = NULL, "createdAt" = now(), "completedAt" = NULL, "retiredAt" = NULL`,
      [organizationId, to.kekVersion, to.canaryCiphertext, sealed.fromCanaryCiphertext, sealed.sealedToken, sealed.sealedFromKey],
    );
  }

  /** The change is done. Also before the vault row. Without `returnTo` the caller has the new token, so nothing is kept to return it again. */
  async complete(em: EntityManager, orgVault: OrganizationVault, to: KeyVersion, returnTo: ReturnTo | undefined): Promise<void> {
    // A change that began before this table existed has no row yet.
    await em.query(
      `INSERT INTO "organization_vault_handovers" ("organizationId", "toKekVersion", "toCanaryCiphertext", "fromCanaryCiphertext", "returnTo", "completedAt") VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT ("organizationId") DO UPDATE SET "toKekVersion" = EXCLUDED."toKekVersion", "toCanaryCiphertext" = EXCLUDED."toCanaryCiphertext", "returnTo" = EXCLUDED."returnTo", "completedAt" = now(), "retiredAt" = NULL`,
      [orgVault.organizationId, to.kekVersion, to.canaryCiphertext, orgVault.canaryCiphertext, returnTo ?? null],
    );
    if (!returnTo) await this.forgetSealedParts(em, orgVault.organizationId, to.kekVersion);
  }

  /** The new token of a complete change, for the holder of the key it replaced, as long as {@link ReturnTo} allows. */
  async tokenToReturn(orgVault: OrganizationVault, kFrom: Buffer, returnTo: ReturnTo): Promise<string | undefined> {
    const handover = await this.find(orgVault.organizationId);
    if (!handover?.completedAt || handover.toKekVersion !== orgVault.kekVersion || !verifyCanary(handover.fromCanaryCiphertext, orgVault.canaryExpected, kFrom)) return undefined;
    if (!(await this.mayReturn(this.dataSource, orgVault, returnTo))) return undefined;
    return this.openToken(orgVault, handover, kFrom);
  }

  /** Whether the token may be returned at this moment. In a transaction with a lock, so that a first use of the new token comes before or after it. */
  async mayReturn(em: Pick<EntityManager, 'query'>, orgVault: OrganizationVault, returnTo: ReturnTo, lock: '' | 'FOR UPDATE' = ''): Promise<boolean> {
    const rows: unknown[] = await em.query(
      `SELECT 1 FROM "organization_vault_handovers" WHERE "organizationId" = $1 AND "toKekVersion" = $2 AND "returnTo" = $3 AND "sealedToken" IS NOT NULL
          AND "completedAt" > clock_timestamp() - interval '${RETURN_FOR}' ${lock}`,
      [orgVault.organizationId, orgVault.kekVersion, returnTo],
    );
    return rows.length > 0;
  }

  async discard(em: EntityManager, organizationId: string): Promise<void> {
    await em.query(`DELETE FROM "organization_vault_handovers" WHERE "organizationId" = $1`, [organizationId]);
  }

  /**
   * Somebody has just shown the key of `kekVersion`, which is the one in use.
   * Before it is accepted for anything: from now on it must not be returned to
   * anybody, so if that cannot be recorded, this throws.
   */
  async acknowledge(organizationId: string, kekVersion: number): Promise<void> {
    await this.forgetSealedParts(this.dataSource, organizationId, kekVersion);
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
    await this.dataSource.query(`UPDATE "organization_vault_handovers" SET "sealedToken" = NULL, "sealedFromKey" = NULL WHERE "completedAt" < now() - interval '${RETURN_FOR}' AND ("sealedToken" IS NOT NULL OR "sealedFromKey" IS NOT NULL)`);
    await this.dataSource.query(`DELETE FROM "organization_vault_handovers" WHERE "retiredAt" IS NOT NULL AND "sealedToken" IS NULL`);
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
