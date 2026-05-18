import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { CreateSecretRefDTO, FlowSecretBinding, OrganizationVault, OrgVaultStatusENUM, SecretAccessLog, SecretRef, SecretAccessActorTypeENUM, SecretAccessSourceENUM, uuidv7 } from '@kineticflux/shared-dto';
import { SecretAccessActionENUM } from '@kineticflux/shared-dto/dist/secrets/secretAccessLog.entity';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/dist/shared/enums/secretRefMigrationState.enum';
import { SecretKindENUM } from '@kineticflux/shared-dto/dist/shared/enums/secretKind.enum';
import { DataSource, Repository } from 'typeorm';
import * as crypto from 'crypto';
import { randomUUID } from 'crypto';
import { InjectDataSource } from '@nestjs/typeorm';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { VaultClient } from './vault.client';
import { KDerivedCacheService } from '../../orgVault/services/kDerivedCache.service';
import { aesGcmDecrypt, aesGcmEncrypt, packAesGcm, unpackAesGcm } from '../../orgVault/utils/aesGcm.util';
import { computeAdvisoryLockKey } from '../../orgVault/utils/advisoryLock.util';

export interface UpdateSecretRefPayload {
  name?: string;
  value?: string;
}

@Injectable()
export class SecretRefService {
  constructor(
    @InjectRepository(SecretRef, 'read')
    private readonly readRepo: Repository<SecretRef>,
    @InjectRepository(SecretRef) private readonly repo: Repository<SecretRef>,
    @InjectRepository(FlowSecretBinding)
    private readonly bindingRepo: Repository<FlowSecretBinding>,
    @InjectRepository(OrganizationVault, 'read')
    private readonly orgVaultRead: Repository<OrganizationVault>,
    @InjectRepository(SecretAccessLog)
    private readonly secretAccessLogWrite: Repository<SecretAccessLog>,
    private readonly vault: VaultClient,
    private readonly events: KFEventEmitterV2,
    private readonly kDerivedCache: KDerivedCacheService,
    @InjectDataSource()
    private readonly dataSource: DataSource,
  ) {}

  async list(organizationId: string, kind?: string): Promise<SecretRef[]> {
    return this.readRepo.find({
      where: {
        organizationId,
        isActive: true,
        ...(kind ? { kind: kind as SecretRef['kind'] } : {}),
      },
      order: { name: 'ASC' },
    });
  }

  /**
   * List the user-facing names of secrets bound to a specific flow within a
   * specific organization. Returns names only — never values.
   *
   * The query joins SecretRefs to FlowSecretBindings and filters by BOTH
   * organizationId AND flowId. Filtering by only one (the langflow regression)
   * would leak variable names across orgs/flows. Distinct-on the secretRef
   * because a single secret can be bound to multiple node fields in the same
   * flow.
   *
   * Used by the Assist `list_user_variables` tool so the LLM can see what
   * credentials the user has already provided and avoid re-prompting.
   */
  async listVariableNamesForFlow(organizationId: string, flowId: string): Promise<Array<{ variableName: string; displayName: string | null; kind: string | null }>> {
    const rows = await this.readRepo
      .createQueryBuilder('sr')
      .innerJoin(FlowSecretBinding, 'fsb', 'fsb.secretRefId = sr.secretRefId')
      .where('sr.organizationId = :organizationId', { organizationId })
      .andWhere('sr.isActive = TRUE')
      .andWhere('fsb.flowId = :flowId', { flowId })
      .select('sr.name', 'name')
      .addSelect('sr.kind', 'kind')
      .distinct(true)
      .orderBy('sr.name', 'ASC')
      .getRawMany<{ name: string; kind: string | null }>();
    return rows.map((r) => ({
      variableName: r.name,
      displayName: r.name,
      kind: r.kind ?? null,
    }));
  }

  async create(organizationId: string, dto: CreateSecretRefDTO, actorUserId: string, ipAddress?: string): Promise<SecretRef> {
    const secretRefId = uuidv7();
    // Suffix-only path under the `secret/` KV mount. The `secret/data/` (KV v2
    // data endpoint) prefix is added by the VaultClient — stored paths must
    // NOT include it. See svc/src/secretRefs/services/vault.client.ts.
    const vaultPath = `orgs/${organizationId}/${secretRefId}`;

    // Determine if this org has Phase 2 vault initialized.
    const orgVault = await this.orgVaultRead.findOne({ where: { organizationId } });
    const isPhase2 = orgVault?.status === OrgVaultStatusENUM.ACTIVE;

    if (isPhase2) {
      return this.createPhase2(organizationId, secretRefId, vaultPath, dto, actorUserId, orgVault);
    }

    // Phase 1 fallback: write plaintext to Vault KV.
    return this.createPhase1(organizationId, secretRefId, vaultPath, dto, actorUserId, ipAddress);
  }

  /**
   * Phase 2 create: DEK inner-wrap under K_derived, Transit outer-wrap.
   * Checks rotation advisory lock first; throws ConflictException when locked or
   * when K_derived is not cached.
   */
  private async createPhase2(organizationId: string, secretRefId: string, vaultPath: string, dto: CreateSecretRefDTO, actorUserId: string, orgVault: OrganizationVault): Promise<SecretRef> {
    // Probe rotation lock — fail fast. We acquire and immediately release;
    // "acquired=false" means someone else holds it (rotation is in progress).
    const rotationLockKey = computeAdvisoryLockKey(organizationId, 'rotation');
    const probe = await this.dataSource.query<Array<{ acquired: boolean }>>('SELECT pg_try_advisory_lock($1) AS acquired', [rotationLockKey]);
    if (!probe[0].acquired) {
      throw new ConflictException('ROTATION_IN_PROGRESS — retry after rotation completes');
    }
    // Release immediately; we only needed to check whether it was held.
    await this.dataSource.query('SELECT pg_advisory_unlock($1)', [rotationLockKey]);

    // Require K_derived in cache — admin must run /verify-token first.
    const kDerived = this.kDerivedCache.getForKekVersion(organizationId, orgVault.kekVersion);
    if (!kDerived) {
      throw new ConflictException('VAULT_LOCKED — admin must run /verify-token before secrets can be written');
    }

    // Generate fresh DEK, encrypt value, inner-wrap DEK, transit-encrypt inner blob.
    const dek = crypto.randomBytes(32);
    const valueCt = aesGcmEncrypt(Buffer.from(dto.value, 'utf8'), dek);
    const valueCtPacked = packAesGcm(valueCt);
    const innerBlob = aesGcmEncrypt(dek, kDerived);
    const innerBlobPacked = packAesGcm(innerBlob);
    const wrappedDek = await this.vault.transitEncrypt(orgVault.transitKeyName, Buffer.from(innerBlobPacked, 'utf8'));

    // Write the encrypted value blob to Vault KV (never the plaintext).
    await this.vault.kvWriteVersion(vaultPath, valueCtPacked);

    // Persist SecretRef row.
    const saved = await this.repo.save({
      secretRefId,
      organizationId,
      name: dto.name,
      kind: dto.kind,
      vaultPath,
      wrappedDek,
      kekVersion: orgVault.kekVersion,
      migrationState: SecretRefMigrationStateENUM.PHASE2,
      isActive: true,
    });

    // Audit DEK_WRAP.
    await this.secretAccessLogWrite.save({
      organizationId,
      secretRefId,
      actorType: SecretAccessActorTypeENUM.USER,
      actorId: actorUserId,
      source: SecretAccessSourceENUM.SVC,
      action: SecretAccessActionENUM.DEK_WRAP,
      succeeded: true,
    });

    await this.events.sendMessage('secretref.created', { secretRefId, organizationId });
    return saved;
  }

  /**
   * Phase 1 create: write plaintext to Vault KV. Existing behavior.
   */
  private async createPhase1(organizationId: string, secretRefId: string, vaultPath: string, dto: CreateSecretRefDTO, actorUserId: string, ipAddress?: string): Promise<SecretRef> {
    await this.vault.write(vaultPath, dto.value, {
      organizationId,
      secretRefId,
      actorType: SecretAccessActorTypeENUM.USER,
      actorId: actorUserId,
      source: SecretAccessSourceENUM.SVC,
      ipAddress,
    });
    try {
      const saved = await this.repo.save({
        secretRefId,
        organizationId,
        name: dto.name,
        kind: dto.kind,
        vaultPath,
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        isActive: true,
      });
      await this.events.sendMessage('secretref.created', {
        secretRefId,
        organizationId,
      });
      return saved;
    } catch (err) {
      // Compensating delete so a Vault entry without a row doesn't linger.
      await this.vault
        .delete(vaultPath, {
          organizationId,
          secretRefId,
          actorType: SecretAccessActorTypeENUM.SYSTEM,
          actorId: actorUserId,
          source: SecretAccessSourceENUM.SVC,
          ipAddress,
        })
        .catch(() => {});
      throw err;
    }
  }

  /**
   * Update a SecretRef. Only `name` and `value` are mutable.
   *
   * When `value` is provided and the org is Phase 2 ACTIVE, a new DEK inner-wrap
   * is generated (mirrors `create` Phase 2 logic). When `value` is provided and
   * the org is Phase 1 / uninitialized, the plaintext is overwritten via
   * `vault.write`. Name-only updates skip all Vault writes.
   */
  async update(organizationId: string, secretRefId: string, payload: UpdateSecretRefPayload, actorUserId: string, ipAddress?: string): Promise<SecretRef> {
    const ref = await this.repo.findOne({ where: { secretRefId, organizationId } });
    if (!ref) throw new NotFoundException('SecretRef not found');

    // Apply name change if provided.
    if (payload.name !== undefined) {
      ref.name = payload.name;
    }

    // Apply value change if provided.
    if (payload.value !== undefined) {
      const orgVault = await this.orgVaultRead.findOne({ where: { organizationId } });
      const isPhase2 = orgVault?.status === OrgVaultStatusENUM.ACTIVE;

      if (isPhase2) {
        // Same lock-probe + K_derived lookup as create.
        const rotationLockKey = computeAdvisoryLockKey(organizationId, 'rotation');
        const probe = await this.dataSource.query<Array<{ acquired: boolean }>>('SELECT pg_try_advisory_lock($1) AS acquired', [rotationLockKey]);
        if (!probe[0].acquired) {
          throw new ConflictException('ROTATION_IN_PROGRESS — retry after rotation completes');
        }
        await this.dataSource.query('SELECT pg_advisory_unlock($1)', [rotationLockKey]);

        const kDerived = this.kDerivedCache.getForKekVersion(organizationId, orgVault.kekVersion);
        if (!kDerived) {
          throw new ConflictException('VAULT_LOCKED — admin must run /verify-token before secrets can be written');
        }

        const dek = crypto.randomBytes(32);
        const valueCt = aesGcmEncrypt(Buffer.from(payload.value, 'utf8'), dek);
        const valueCtPacked = packAesGcm(valueCt);
        const innerBlob = aesGcmEncrypt(dek, kDerived);
        const innerBlobPacked = packAesGcm(innerBlob);
        const wrappedDek = await this.vault.transitEncrypt(orgVault.transitKeyName, Buffer.from(innerBlobPacked, 'utf8'));

        await this.vault.kvWriteVersion(ref.vaultPath, valueCtPacked);

        ref.wrappedDek = wrappedDek;
        ref.kekVersion = orgVault.kekVersion;
        ref.migrationState = SecretRefMigrationStateENUM.PHASE2;

        // Audit DEK_WRAP for the value update.
        await this.secretAccessLogWrite.save({
          organizationId,
          secretRefId,
          actorType: SecretAccessActorTypeENUM.USER,
          actorId: actorUserId,
          source: SecretAccessSourceENUM.SVC,
          action: SecretAccessActionENUM.DEK_WRAP,
          succeeded: true,
        });
      } else {
        // Phase 1 fallback: overwrite plaintext in Vault KV via legacy write.
        await this.vault.write(ref.vaultPath, payload.value, {
          organizationId,
          secretRefId,
          actorType: SecretAccessActorTypeENUM.USER,
          actorId: actorUserId,
          source: SecretAccessSourceENUM.SVC,
          ipAddress,
        });
      }
    }

    const saved = await this.repo.save(ref);
    await this.events.sendMessage('secretref.updated', { secretRefId, organizationId });
    return saved;
  }

  /**
   * AssistService-only entry point: encrypt a plaintext provided through an
   * inline form and persist a SecretRef the LLM can reference by name. Never
   * called from a route the LLM has visibility into — the secret value comes
   * straight from the frontend on a separate (redacted) channel.
   *
   * Returns the user-facing variableName (== SecretRef.name) plus the
   * SecretRef id for downstream binding.
   */
  async createFromForm(organizationId: string, flowId: string, actorUserId: string, plaintext: string, displayName?: string): Promise<{ variableName: string; secretRefId: string }> {
    // Build a stable, distinguishable variable name. Pattern aligns with the
    // Assist tool contract: KF_VAR_<slug>_<rand>. The slug comes from the
    // displayName when provided so users can recognize the variable later.
    const slugSource =
      (displayName ?? 'secret')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'secret';
    const rand = randomUUID().split('-')[0];
    const variableName = `KF_VAR_${slugSource}_${rand}`;
    const created = await this.create(
      organizationId,
      {
        name: variableName,
        kind: SecretKindENUM.GENERIC,
        value: plaintext,
      },
      actorUserId,
    );
    // flowId is captured for the audit trail / future binding; the bindings
    // table is rebuilt by FlowService.update when the secret is wired into a
    // node, so no immediate insert here.
    void flowId;
    return { variableName: created.name, secretRefId: created.secretRefId };
  }

  /**
   * Reads and decrypts the raw string value of a SecretRef owned by the given org.
   *
   * Handles both Phase 1 (plaintext KV read) and Phase 2 (DEK inner-wrap + AES-GCM
   * decrypt). Used by `ConnectorInstanceService.update` to reconstruct the current
   * credsJson before applying a `credsJsonPatch`.
   *
   * Throws `NotFoundException` when the SecretRef does not exist or belongs to a
   * different org. Throws `ConflictException` when the org is Phase 2 ACTIVE but
   * K_derived is not in cache (admin must run /verify-token first).
   *
   * @throws NotFoundException when no SecretRef matches the id (including soft-deleted/inactive rows — see isActive: true filter).
   * @throws ConflictException when the org's vault is Phase 2 ACTIVE but K_derived is not in cache.
   */
  async resolve(organizationId: string, secretRefId: string): Promise<string> {
    // Filter `isActive: true` at the access layer so soft-deleted refs (rotated-out
    // credentials marked inactive but retained for audit) cannot be decrypted. If
    // an instance row is somehow pointed at a soft-deleted ref (race during rotation,
    // bad rollback, buggy migration), fail loudly instead of decrypting stale creds.
    // Other callers (list, audit, restore) may legitimately need to see inactive
    // refs and use their own repo lookups — this filter is scoped to resolve() only.
    const ref = await this.readRepo.findOne({ where: { secretRefId, organizationId, isActive: true } });
    if (!ref) throw new NotFoundException(`SecretRef ${secretRefId} not found or inactive`);

    const orgVault = await this.orgVaultRead.findOne({ where: { organizationId } });

    // Phase 2 read requires all three — vault ACTIVE, ref already migrated to PHASE2, and DEK
    // present. The migration state machine guarantees wrappedDek != null iff migrationState ==
    // PHASE2; the redundancy is defense in depth against transient migration states where one but
    // not the other might be temporarily set. See orgVault.service.ts Step 4f (atomic update) and
    // Step 4i (rollback nulls wrappedDek atomically with state reset to PHASE1).
    const isPhase2 = orgVault?.status === OrgVaultStatusENUM.ACTIVE
      && ref.migrationState === SecretRefMigrationStateENUM.PHASE2
      && ref.wrappedDek != null;

    if (isPhase2) {
      // Phase 2: transit-decrypt the wrapped DEK, then AES-GCM decrypt the value blob.
      const kDerived = this.kDerivedCache.getForKekVersion(organizationId, orgVault!.kekVersion);
      if (!kDerived) {
        throw new ConflictException('VAULT_LOCKED — admin must run /verify-token before secrets can be read');
      }
      // Canonical tokenCreate pattern — mirrors OrgVaultService.resolveSecrets() exactly.
      // A short-lived child token scoped to the decrypt policy is safer than using the
      // long-lived service token directly, and avoids reaching into VaultClient internals.
      // See OrgVaultService around line 921 for the canonical usage.
      const childToken = await this.vault.tokenCreate({
        policies: ['svc-org-vault-decrypt'],
        metadata: { org_id: organizationId },
        ttlSeconds: 60,
      });
      const innerBlobBuf = await this.vault.transitDecrypt(orgVault!.transitKeyName, ref.wrappedDek!, { childToken: childToken.clientToken });
      const innerBlob = unpackAesGcm(innerBlobBuf.toString('utf8'));
      const dek = aesGcmDecrypt(innerBlob, kDerived);
      const { value: valueCtPacked } = await this.vault.kvReadVersion(ref.vaultPath);
      const valueCt = unpackAesGcm(valueCtPacked);
      const plainBuf = aesGcmDecrypt(valueCt, dek);
      return plainBuf.toString('utf8');
    }

    // Phase 1: plaintext KV read.
    return this.vault.read(ref.vaultPath, {
      organizationId,
      secretRefId,
      actorType: SecretAccessActorTypeENUM.SYSTEM,
      actorId: 'connector-instance-patch',
      source: SecretAccessSourceENUM.SVC,
    });
  }

  async softDelete(organizationId: string, secretRefId: string, actorUserId: string, ipAddress?: string): Promise<{ hardDeleted: boolean }> {
    const ref = await this.repo.findOne({
      where: { secretRefId, organizationId },
    });
    if (!ref) throw new NotFoundException('SecretRef not found');

    const bindingCount = await this.bindingRepo.count({
      where: { secretRefId, organizationId },
    });
    if (bindingCount > 0) {
      ref.isActive = false;
      await this.repo.save(ref);
      await this.events.sendMessage('secretref.deleted', {
        secretRefId,
        organizationId,
        hardDeleted: false,
      });
      return { hardDeleted: false };
    }
    await this.vault
      .delete(ref.vaultPath, {
        organizationId,
        secretRefId,
        actorType: SecretAccessActorTypeENUM.USER,
        actorId: actorUserId,
        source: SecretAccessSourceENUM.SVC,
        ipAddress,
      })
      .catch(() => {});
    await this.repo.remove(ref);
    await this.events.sendMessage('secretref.deleted', {
      secretRefId,
      organizationId,
      hardDeleted: true,
    });
    return { hardDeleted: true };
  }
}
