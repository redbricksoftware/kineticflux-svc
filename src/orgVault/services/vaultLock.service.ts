import { Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { OrganizationVault, OrgVaultStatusENUM } from '@kineticflux/shared-dto';
import { VAULT_LOCK_FANOUT_CHANNEL } from '../../shared/eventing/fanout.constants.js';
import { type FanoutSubscription, RedisFanoutBus } from '../../shared/eventing/redisFanoutBus.service.js';
import { VaultClient } from '../../secretRefs/services/vault.client.js';
import { verifyCanary } from '../utils/canary.util.js';
import { KDerivedCacheService } from './kDerivedCache.service.js';
import { ResolvedSecretCacheService } from './resolvedSecretCache.service.js';
import { VaultHandoverService } from './vaultHandover.service.js';

const SWEEP_INTERVAL_MS = 30_000;

/**
 * What a vault lock means (svc-077-04, svc-074-01, ruling D14).
 *
 * THE AUTHORITY IS POSTGRES. `organization_vaults.status` is read from the
 * writer before every secret read, ahead of any cache, so once the lock commits
 * no instance serves a new reader, whatever it still has in memory. Redis only
 * tells the other instances to drop their copies sooner. When Redis is down the
 * lock is just as effective: an instance drops its copies at the first read it
 * refuses, or at the next {@link sweep}. When Postgres is down the status read
 * throws and nothing is served.
 *
 * RUNS IN PROGRESS may use secrets until they end. The lock records which runs
 * were RUNNING, in the same transaction that sets the status, together with the
 * sealed key they need. The key leaves `organization_vaults`, so nothing else
 * can unseal it, and is deleted when the last of those runs has ended or the
 * vault is unlocked.
 *
 * WITH AUTO-UNSEAL OFF there is no sealed key to hand over, so a run in progress
 * fails at its next encrypted secret. What it did before that stays done. This is
 * accepted (ruling D36), not a gap to close: keeping such a run alive would take
 * storing a key that the organization chose not to have stored.
 */
@Injectable()
export class VaultLockService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(VaultLockService.name);
  private subscription?: FanoutSubscription;
  private timer?: NodeJS.Timeout;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly vault: VaultClient,
    private readonly kDerivedCache: KDerivedCacheService,
    private readonly resolvedSecretCache: ResolvedSecretCacheService,
    private readonly bus: RedisFanoutBus,
    private readonly handovers: VaultHandoverService,
  ) {}

  onApplicationBootstrap(): void {
    this.subscription = this.bus.subscribe<{ organizationId: string }>(VAULT_LOCK_FANOUT_CHANNEL, ({ organizationId }) => this.evict(organizationId));
    this.timer = setInterval(() => {
      this.sweep().catch((err: unknown) => this.logger.warn(`vault lock sweep failed: ${err instanceof Error ? err.message : String(err)}`));
    }, SWEEP_INTERVAL_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    clearInterval(this.timer);
    this.subscription?.unsubscribe();
  }

  /**
   * Lock the vault for every instance. Locking a locked vault changes nothing:
   * runs that started since the first lock stay refused.
   */
  async lock(organizationId: string): Promise<void> {
    await this.dataSource.transaction(async (em) => {
      const vault = await em.findOne(OrganizationVault, { where: { organizationId }, lock: { mode: 'pessimistic_write' } });
      if (vault?.status !== OrgVaultStatusENUM.ACTIVE) return;
      const sealed = vault.autoUnsealEnabled && vault.sealedKekVersion === vault.kekVersion;
      await em.query(
        `INSERT INTO "organization_vault_run_grants" ("organizationId", "flowRunIds", "kekVersion", "sealTransitKeyName", "sealedKDerived")
         SELECT $1, array_agg("flowRunId"), $2, $3, $4 FROM "flow_runs" WHERE "organizationId" = $1 AND "status" = 'RUNNING' HAVING count(*) > 0`,
        [organizationId, vault.kekVersion, sealed ? vault.sealTransitKeyName : null, sealed ? vault.sealedKDerived : null],
      );
      await em.update(OrganizationVault, { organizationId }, { status: OrgVaultStatusENUM.LOCKED, sealedKDerived: () => 'NULL', sealedKekVersion: () => 'NULL' });
    });
    this.evict(organizationId);
    // Not awaited: the lock holds already, and without Redis this only fails after a while.
    void this.bus.publish(VAULT_LOCK_FANOUT_CHANNEL, { organizationId });
  }

  /**
   * LOCKED to ACTIVE. Only for a caller that has just proved possession of the
   * org token or of enough recovery shares, for the key of this version, with the
   * seal of that key if there is one. Returns whether it was locked.
   */
  async unlock(organizationId: string, kekVersion: number, seal: Partial<Pick<OrganizationVault, 'sealedKDerived' | 'sealedKekVersion' | 'sealTransitKeyName'>> = {}): Promise<boolean> {
    return this.dataSource.transaction(async (em) => {
      const { affected } = await em.update(OrganizationVault, { organizationId, kekVersion, status: OrgVaultStatusENUM.LOCKED }, { status: OrgVaultStatusENUM.ACTIVE, ...seal });
      if (affected !== 1) return false;
      await em.query(`DELETE FROM "organization_vault_run_grants" WHERE "organizationId" = $1`, [organizationId]);
      return true;
    });
  }

  /**
   * Whether a LOCKED vault may still be read for this run: it was in progress
   * when the vault was locked, and still is. A refusal also drops whatever this
   * instance holds for the org.
   */
  async mayStillRead(organizationId: string, flowRunId: string | undefined): Promise<boolean> {
    const rows: unknown[] = flowRunId
      ? await this.dataSource.query(
          `SELECT 1 FROM "organization_vault_run_grants" g
             JOIN "flow_runs" r ON r."flowRunId" = $2 AND r."organizationId" = g."organizationId" AND r."status" = 'RUNNING'
            WHERE g."organizationId" = $1 AND $2 = ANY(g."flowRunIds")`,
          [organizationId, flowRunId],
        )
      : [];
    if (rows.length === 0) this.evict(organizationId);
    return rows.length > 0;
  }

  /**
   * The key for a run that {@link mayStillRead}. It never enters the shared
   * cache; the caller owns the buffer and zeroes it. Undefined when auto-unseal
   * was off at the lock: the run then fails at this secret (ruling D36).
   */
  async keyForRunInProgress(orgVault: OrganizationVault, kekVersion: number): Promise<Buffer | undefined> {
    const rows: Array<{ kekVersion: number; sealTransitKeyName: string | null; sealedKDerived: string | null }> = await this.dataSource.query(
      `SELECT "kekVersion", "sealTransitKeyName", "sealedKDerived" FROM "organization_vault_run_grants" WHERE "organizationId" = $1`,
      [orgVault.organizationId],
    );
    const { kekVersion: sealedVersion, sealTransitKeyName, sealedKDerived } = rows[0] ?? {};
    if (!sealTransitKeyName || !sealedKDerived || !orgVault.canaryCiphertext) return undefined;
    const key = await this.vault.transitDecryptServiceToken(sealTransitKeyName, sealedKDerived);
    if (!verifyCanary(orgVault.canaryCiphertext, orgVault.canaryExpected, key)) {
      key.fill(0);
      this.logger.error(`sealed key for the runs in progress of org ${orgVault.organizationId} failed canary verification`);
      return undefined;
    }
    if (kekVersion === sealedVersion) return key;
    // Locked in the middle of a key change: some secrets are under the new key already.
    try {
      return kekVersion === orgVault.pendingKekVersion ? await this.handovers.pendingKey(orgVault, key) : undefined;
    } finally {
      key.fill(0);
    }
  }

  /** Drop what this instance missed, and the keys of runs that have ended. A run that is queued again between attempts is still in progress. */
  async sweep(): Promise<void> {
    const cached = [...new Set([...this.kDerivedCache.orgIds(), ...this.resolvedSecretCache.orgIds()])];
    if (cached.length > 0) {
      const locked: Array<{ organizationId: string }> = await this.dataSource.query(`SELECT "organizationId" FROM "organization_vaults" WHERE "status" = 'LOCKED' AND "organizationId" = ANY($1::uuid[])`, [cached]);
      for (const { organizationId } of locked) this.evict(organizationId);
    }
    await this.dataSource.query(
      `DELETE FROM "organization_vault_run_grants" g
        WHERE NOT EXISTS (SELECT 1 FROM "flow_runs" r WHERE r."flowRunId" = ANY(g."flowRunIds") AND r."organizationId" = g."organizationId" AND r."status" IN ('QUEUED', 'RUNNING'))`,
    );
  }

  private evict(organizationId: string): void {
    this.kDerivedCache.drop(organizationId);
    this.resolvedSecretCache.dropOrg(organizationId);
  }
}
