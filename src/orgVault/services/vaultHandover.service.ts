import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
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
  /** Of a change in progress: who began it. Of a complete one: who may get the new token again. */
  returnTo: ReturnTo | null;
}

/**
 * Who may be given the new token again, if the answer that had it was lost
 * (ruling D52): whoever has the old key, by its token or by its recovery shares,
 * for a change that was made with a token, and after a recovery only somebody
 * with the very shares that were used. The key of the shares and that of the old
 * token are the same, so whoever has the token could make other shares.
 *
 * A new vault has no old key (web-910-02). Its place takes a random key that the
 * caller of initialize sends with the request, and only that person may ask.
 * 'init-own' when they chose the token themselves: they have it, but not the shares.
 */
export type ReturnTo = 'token' | `shares:${string}` | `init:${string}` | `init-own:${string}`;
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
 * token. If it was generated, until somebody has shown it: as long as there is a
 * record, nobody may know the token, and the status says so. The caller may not
 * have got the answer, so the same request returns the same token again (see
 * {@link ReturnTo}), but only for ten minutes, and never once the new token was
 * used: the key may have been changed because the old one had leaked (svc-919-01).
 */
@Injectable()
export class VaultHandoverService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly vault: VaultClient,
  ) {}

  async find(organizationId: string): Promise<VaultHandover | undefined> {
    const rows: VaultHandover[] = await this.dataSource.query(`SELECT "toKekVersion", "fromCanaryCiphertext", "sealedToken", "sealedFromKey", "completedAt", "returnTo" FROM "organization_vault_handovers" WHERE "organizationId" = $1`, [organizationId]);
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
  async record(em: EntityManager, organizationId: string, to: KeyVersion, sealed: SealedHandover, begunBy: ReturnTo): Promise<void> {
    await em.query(
      `INSERT INTO "organization_vault_handovers" ("organizationId", "toKekVersion", "toCanaryCiphertext", "fromCanaryCiphertext", "sealedToken", "sealedFromKey", "returnTo") VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT ("organizationId") DO UPDATE SET "toKekVersion" = EXCLUDED."toKekVersion", "toCanaryCiphertext" = EXCLUDED."toCanaryCiphertext", "fromCanaryCiphertext" = EXCLUDED."fromCanaryCiphertext",
         "sealedToken" = EXCLUDED."sealedToken", "sealedFromKey" = EXCLUDED."sealedFromKey", "returnTo" = EXCLUDED."returnTo", "createdAt" = now(), "completedAt" = NULL`,
      [organizationId, to.kekVersion, to.canaryCiphertext, sealed.fromCanaryCiphertext, sealed.sealedToken, sealed.sealedFromKey, begunBy],
    );
  }

  /**
   * The change is done. Also before the vault row. Without `returnTo` the caller
   * has the new token: {@link discard} the record after the vault row then.
   */
  async complete(em: EntityManager, orgVault: OrganizationVault, to: KeyVersion, returnTo: ReturnTo | undefined): Promise<void> {
    // A change that began before this table existed has no row yet.
    await em.query(
      `INSERT INTO "organization_vault_handovers" ("organizationId", "toKekVersion", "toCanaryCiphertext", "fromCanaryCiphertext", "returnTo", "completedAt") VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT ("organizationId") DO UPDATE SET "toKekVersion" = EXCLUDED."toKekVersion", "toCanaryCiphertext" = EXCLUDED."toCanaryCiphertext", "returnTo" = EXCLUDED."returnTo", "sealedFromKey" = NULL, "completedAt" = now()`,
      [orgVault.organizationId, to.kekVersion, to.canaryCiphertext, orgVault.canaryCiphertext, returnTo ?? null],
    );
  }

  /** A vault was created with this token. `kFrom` is of the key that the caller sent. In the transaction that creates it. */
  async recordInitialized(em: EntityManager, organizationId: string, to: KeyVersion, sealed: { fromCanaryCiphertext: string; sealedToken: string }, returnTo: ReturnTo): Promise<void> {
    await em.query(
      `INSERT INTO "organization_vault_handovers" ("organizationId", "toKekVersion", "toCanaryCiphertext", "fromCanaryCiphertext", "sealedToken", "returnTo", "completedAt") VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT ("organizationId") DO UPDATE SET "toKekVersion" = EXCLUDED."toKekVersion", "toCanaryCiphertext" = EXCLUDED."toCanaryCiphertext", "fromCanaryCiphertext" = EXCLUDED."fromCanaryCiphertext",
         "sealedToken" = EXCLUDED."sealedToken", "sealedFromKey" = NULL, "returnTo" = EXCLUDED."returnTo", "createdAt" = now(), "completedAt" = now()`,
      [organizationId, to.kekVersion, to.canaryCiphertext, sealed.fromCanaryCiphertext, sealed.sealedToken, returnTo],
    );
  }

  /** The record of a complete change whose new token can be returned at this moment, to whoever proves to be one of `callers`. */
  async returnable(orgVault: OrganizationVault, callers: readonly ReturnTo[]): Promise<VaultHandover | undefined> {
    const handover = await this.find(orgVault.organizationId);
    return handover?.completedAt && handover.toKekVersion === orgVault.kekVersion && (await this.mayReturn(this.dataSource, orgVault, callers)) ? handover : undefined;
  }

  isFromKey(orgVault: OrganizationVault, handover: VaultHandover, key: Buffer): boolean {
    return verifyCanary(handover.fromCanaryCiphertext, orgVault.canaryExpected, key);
  }

  /** Whether the token may be returned at this moment. In a transaction with a lock, so that a first use of the new token comes before or after it. */
  async mayReturn(em: Pick<EntityManager, 'query'>, orgVault: OrganizationVault, callers: readonly ReturnTo[], lock: '' | 'FOR UPDATE' = ''): Promise<boolean> {
    const rows: unknown[] = await em.query(
      `SELECT 1 FROM "organization_vault_handovers" WHERE "organizationId" = $1 AND "toKekVersion" = $2 AND "returnTo" = ANY($3) AND "sealedToken" IS NOT NULL
          AND "completedAt" > clock_timestamp() - interval '${RETURN_FOR}' ${lock}`,
      [orgVault.organizationId, orgVault.kekVersion, callers],
    );
    return rows.length > 0;
  }

  /** Since when the organization has a generated token that nobody has shown yet, so that perhaps nobody has it. */
  async unconfirmedSince(organizationId: string): Promise<Date | null> {
    const handover = await this.find(organizationId);
    return handover?.returnTo?.startsWith('init-own:') ? null : (handover?.completedAt ?? null);
  }

  async discard(em: EntityManager, organizationId: string): Promise<void> {
    await em.query(`DELETE FROM "organization_vault_handovers" WHERE "organizationId" = $1`, [organizationId]);
  }

  /**
   * Somebody has just shown the token of `kekVersion`, which is the one in use.
   * Before it is accepted for anything: from now on it must not be returned to
   * anybody, so if that cannot be recorded, this throws.
   */
  async tokenShown(organizationId: string, kekVersion: number): Promise<void> {
    await this.dataSource.query(`DELETE FROM "organization_vault_handovers" WHERE "organizationId" = $1 AND "toKekVersion" = $2 AND "completedAt" IS NOT NULL`, [organizationId, kekVersion]);
  }

  /** The same for its recovery shares. Whether anybody has the token, that does not say. */
  async sharesShown(organizationId: string, kekVersion: number): Promise<void> {
    await this.dataSource.query(`UPDATE "organization_vault_handovers" SET "sealedToken" = NULL WHERE "organizationId" = $1 AND "toKekVersion" = $2 AND "completedAt" IS NOT NULL`, [organizationId, kekVersion]);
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

  /** The time in which the new token can be returned is over. */
  async sweep(): Promise<void> {
    await this.dataSource.query(`UPDATE "organization_vault_handovers" SET "sealedToken" = NULL WHERE "completedAt" < now() - interval '${RETURN_FOR}' AND "sealedToken" IS NOT NULL`);
  }

  private async open(orgVault: OrganizationVault, sealed: string, key: Buffer): Promise<Buffer | undefined> {
    const inner = await removeTransitLayer(this.vault, orgVault.transitKeyName, sealed, await decryptToken(this.vault, orgVault.organizationId));
    try {
      return openUnderKey(inner, key);
    } catch {
      return undefined;
    }
  }
}
