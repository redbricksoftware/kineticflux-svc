/**
 * secretrefser-1-1 (MED, encryption-at-rest) + 1-2 — REAL-Vault coverage of
 * SecretRefService.update()'s value path.
 *
 * Test shape: NestJS TestingModule + real Postgres + **real Vault testcontainer**
 * (booted once by Jest globalSetup — see `test/helpers/vaultTestcontainer.ts`).
 * The production `VaultClient` talks to Transit + KV v2 inside the container, so
 * the DEK inner-wrap / AES-GCM / Transit outer-wrap round-trip executes against
 * real Vault APIs against real DB rows. Skipped cleanly when `KF_E2E_VAULT=skip`.
 *
 * update() is a service-internal method (the controller exposes only
 * GET/POST/DELETE), so it is driven directly via `module.get(SecretRefService)`
 * rather than over HTTP — the same way the OAuth token-refresh write-backs and
 * Assist key updates reach it in production.
 *
 * Scenarios (the finding's a/b/c):
 *   (b) ACTIVE vault + PHASE2 ref  → update re-wraps; resolve() returns the NEW value.
 *   (a) STRANDED vault + PHASE2 ref → update THROWS (fail-closed) AND the ciphertext
 *       at the KV path is byte-for-byte UNTOUCHED (no plaintext written). This is the
 *       core encryption-at-rest guarantee: a reconciler-STRANDED vault can no longer
 *       corrupt a live credential by plaintext-overwriting its ciphertext.
 *   (c) No-vault (Phase-1) org + Phase-1 ref → update plaintext-overwrites; resolve()
 *       returns the new value (preserved behavior).
 */

import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { OrganizationVault, OrgVaultStatusENUM, SecretKindENUM, SecretRef } from '@kineticflux/shared-dto';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/enums/secretRefMigrationState.enum';
import { AppModule } from '../../src/app.module.js';
import { SecretRefService } from '../../src/secretRefs/services/secretRef.service.js';
import { VaultClient } from '../../src/secretRefs/services/vault.client.js';
import { OrgVaultService } from '../../src/orgVault/services/orgVault.service.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from '../helpers/seedFixtures.js';
import { isVaultE2EEnabled } from '../helpers/vaultTestcontainer.js';

const describeVault = isVaultE2EEnabled() ? describe : describe.skip;

describeVault('SecretRefService.update — fail-closed vs re-wrap against REAL Vault (secretrefser-1-1 / 1-2)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let secretRefService: SecretRefService;
  let orgVaultService: OrgVaultService;
  let vault: VaultClient;

  let fixture: SeededFixture; // Phase-2 org (vault initialized in beforeAll)
  const userId = randomUUID();

  const uniqueName = (tag: string): string => `KF_INT_${tag}_${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication({ bodyParser: false });
    // app.init() fires OnApplicationBootstrap → VaultPolicyProvisioner writes the
    // `svc-org-vault-decrypt` policy resolve()'s child token needs.
    await app.init();

    ds = module.get(DataSource);
    secretRefService = module.get(SecretRefService);
    orgVaultService = module.get(OrgVaultService);
    vault = module.get(VaultClient);

    fixture = await seedOrgAndFlow(ds);
    // ACTIVE Phase-2 vault (kekVersion 1, K_derived cached).
    await orgVaultService.initialize(fixture.org.organizationId, { recovery: { totalShares: 5, threshold: 3 } }, userId);
  }, 120_000);

  afterAll(async () => {
    // Best-effort cleanup — the test DB is disposable and every id is random, so a
    // cleanup hiccup must never fail the suite.
    try {
      if (fixture) {
        const orgId = fixture.org.organizationId;
        await ds.getRepository(SecretRef).delete({ organizationId: orgId });
        await ds.getRepository(OrganizationVault).delete({ organizationId: orgId });
        await deleteSeededOrg(ds, orgId);
      }
    } catch {
      /* disposable DB — ignore */
    }
    if (app) await app.close();
  });

  it('(b) ACTIVE vault + PHASE2 ref: update re-wraps and resolve() returns the NEW value', async () => {
    const orgId = fixture.org.organizationId;
    const ref = await secretRefService.create(orgId, { name: uniqueName('rewrap'), kind: SecretKindENUM.GENERIC, value: 'value-v1' }, userId);

    // Sanity: created as PHASE2 (ciphertext), resolves to v1.
    const created = await ds.getRepository(SecretRef).findOneOrFail({ where: { secretRefId: ref.secretRefId } });
    expect(created.migrationState).toBe(SecretRefMigrationStateENUM.PHASE2);
    expect(created.wrappedDek).toBeTruthy();
    expect(await secretRefService.resolve(orgId, ref.secretRefId)).toBe('value-v1');

    await secretRefService.update(orgId, ref.secretRefId, { value: 'value-v2' }, userId);

    // Re-wrap landed: still PHASE2, and resolve() (real Transit + AES-GCM) yields v2.
    expect(await secretRefService.resolve(orgId, ref.secretRefId)).toBe('value-v2');
    const after = await ds.getRepository(SecretRef).findOneOrFail({ where: { secretRefId: ref.secretRefId } });
    expect(after.migrationState).toBe(SecretRefMigrationStateENUM.PHASE2);
    expect(after.wrappedDek).toBeTruthy();
  });

  it('(a) STRANDED vault + PHASE2 ref: update THROWS and the ciphertext at the KV path is UNTOUCHED (no plaintext written)', async () => {
    const orgId = fixture.org.organizationId;
    const ref = await secretRefService.create(orgId, { name: uniqueName('stranded'), kind: SecretKindENUM.GENERIC, value: 'sensitive-original' }, userId);

    // The exact ciphertext bytes + KV version BEFORE the (about-to-fail) update.
    const before = await vault.kvReadVersion(ref.vaultPath);
    expect(before.value).not.toContain('sensitive-original'); // it's ciphertext, not plaintext

    // Reconciler marks the vault STRANDED when the org's KEK is gone from Vault.
    await ds.getRepository(OrganizationVault).update({ organizationId: orgId }, { status: OrgVaultStatusENUM.STRANDED });

    try {
      // FAIL CLOSED — must NOT plaintext-overwrite the PHASE2 ciphertext.
      await expect(secretRefService.update(orgId, ref.secretRefId, { value: 'attacker-visible-plaintext' }, userId)).rejects.toThrow(/VAULT_STRANDED/i);

      // The core guarantee: the KV path is byte-for-byte identical — no new version,
      // no plaintext at the ciphertext path.
      const afterCt = await vault.kvReadVersion(ref.vaultPath);
      expect(afterCt.version).toBe(before.version);
      expect(afterCt.value).toBe(before.value);
      expect(afterCt.value).not.toContain('attacker-visible-plaintext');
    } finally {
      // Restore ACTIVE so the shared vault is clean for any later test.
      await ds.getRepository(OrganizationVault).update({ organizationId: orgId }, { status: OrgVaultStatusENUM.ACTIVE });
    }

    // And with the vault healthy again, the ORIGINAL secret still decrypts — proof
    // the fail-closed refusal left the credential intact, not corrupted.
    expect(await secretRefService.resolve(orgId, ref.secretRefId)).toBe('sensitive-original');
  });

  it('(c) no-vault (Phase-1) org + Phase-1 ref: update plaintext-overwrites and resolve() returns the new value', async () => {
    const f2 = await seedOrgAndFlow(ds); // a second org that never initialized a vault
    const orgId = f2.org.organizationId;
    try {
      const ref = await secretRefService.create(orgId, { name: uniqueName('p1'), kind: SecretKindENUM.GENERIC, value: 'p1-v1' }, userId);
      const created = await ds.getRepository(SecretRef).findOneOrFail({ where: { secretRefId: ref.secretRefId } });
      expect(created.migrationState).toBe(SecretRefMigrationStateENUM.PHASE1);
      expect(created.wrappedDek == null).toBe(true);
      expect(await secretRefService.resolve(orgId, ref.secretRefId)).toBe('p1-v1');

      await secretRefService.update(orgId, ref.secretRefId, { value: 'p1-v2' }, userId);

      expect(await secretRefService.resolve(orgId, ref.secretRefId)).toBe('p1-v2');
      const after = await ds.getRepository(SecretRef).findOneOrFail({ where: { secretRefId: ref.secretRefId } });
      expect(after.migrationState).toBe(SecretRefMigrationStateENUM.PHASE1);
    } finally {
      try {
        await ds.getRepository(SecretRef).delete({ organizationId: orgId });
        await deleteSeededOrg(ds, orgId);
      } catch {
        /* disposable DB — ignore */
      }
    }
  });
});
