/**
 * OrgVaultService unit tests.
 *
 * Structure:
 *   Phase 6.0 — harness smoke test (this file)
 *   Phase 6.1 — initialize
 *   Phase 6.2 — verifyToken
 *   Phase 6.3 — rotate
 *   Phase 6.4 — resumeRotation
 *   Phase 6.5 — lock + getStatus
 *   Phase 6.6 — recover
 *   Phase 6.7 — migrate
 *
 * Downstream spec files (6.1–6.7) import createTestHarness from
 * './orgVault.service.harness' and add their tests to the describe
 * blocks below (or to their own files that mirror the same structure).
 */

import { NotFoundException } from '@nestjs/common';
import type { DeepPartial } from 'typeorm';
import type { FlowRun, OrganizationVault, OrgVaultRecoveryShare, SecretAccessLog } from '@kineticflux/shared-dto';
import { OrgVaultStatusENUM } from '@kineticflux/shared-dto';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/enums/secretRefMigrationState.enum';
import { SecretAccessActionENUM } from '@kineticflux/shared-dto/secrets/secretAccessLog.enum';
import { createTestHarness, OrgVaultTestHarness } from './orgVault.service.harness.spec.js';
import { VAULT_VERIFY_MAX_FAILURES } from './vaultUnlockAttemptTracker.service.js';
import { VaultClient } from '../../secretRefs/services/vault.client.js';
import { deriveKDerived } from '../utils/hkdf.util.js';
import { buildCanary } from '../utils/canary.util.js';
import { aesGcmEncrypt, packAesGcm } from '../utils/aesGcm.util.js';
import { split as shamirSplit } from 'shamir-secret-sharing';

/**
 * Assert a promise rejects with an HTTP-error-shaped exception carrying a given
 * status and a message substring. Capturing + narrowing the error avoids
 * nesting `expect.stringContaining(...)` inside a `toMatchObject` literal (which
 * widens the literal to `any` → no-unsafe-assignment).
 */
async function expectRejectsHttp(promise: Promise<unknown>, status: number, messageSubstring: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ status });
  const err = await promise.then(
    () => {
      throw new Error('expected rejection');
    },
    (e: unknown) => e as { message?: string },
  );
  expect(err.message).toContain(messageSubstring);
}

describe('OrgVaultService', () => {
  let h: OrgVaultTestHarness;

  beforeEach(async () => {
    h = await createTestHarness();
  });

  afterEach(() => {
    h.resetMocks();
  });

  // -------------------------------------------------------------------------
  // Smoke test — proves harness wires up cleanly
  // -------------------------------------------------------------------------

  it('builds a harness', () => {
    expect(h.service).toBeDefined();
    expect(h.kDerivedCache).toBeDefined();
    expect(h.vaultClient).toBeDefined();
    expect(h.repos.orgVaultWrite).toBeDefined();
    expect(h.repos.orgVaultRead).toBeDefined();
    expect(h.repos.recoveryShareWrite).toBeDefined();
    expect(h.repos.recoveryShareRead).toBeDefined();
    expect(h.repos.secretRefRead).toBeDefined();
    expect(h.repos.secretAccessLogWrite).toBeDefined();
  });

  it('seedActiveOrg wires findOne on both read and write repos', async () => {
    const vault = h.seedActiveOrg('org-1');
    expect(vault.organizationId).toBe('org-1');
    const fromRead = await h.repos.orgVaultRead.findOne({});
    const fromWrite = await h.repos.orgVaultWrite.findOne({});
    expect(fromRead).toEqual(vault);
    expect(fromWrite).toEqual(vault);
  });

  // -------------------------------------------------------------------------
  // Phase 6.1 — initialize
  // -------------------------------------------------------------------------

  describe('initialize', () => {
    const ORG_ID = 'org-init-test-1';
    const USER_ID = 'user-abc-123';
    // 44-char base58 token with enough entropy (generated value from generatePlatformOrgToken shape)
    const VALID_USER_TOKEN = 'aB3dEfGhJkMnPqRsTuVwXyZ1234567890aB3dEfGhJk';

    beforeEach(() => {
      // By default: no existing vault row → returns null for findOne
      h.repos.orgVaultRead.findOne.mockResolvedValue(null);
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null);

      // save() for orgVault returns an object with expected fields
      (h.repos.orgVaultWrite.save as jest.Mock).mockImplementation((entity: DeepPartial<OrganizationVault>) =>
        Promise.resolve({
          orgVaultId: 'vault-id-init',
          organizationId: entity.organizationId ?? ORG_ID,
          transitKeyName: entity.transitKeyName,
          kekVersion: entity.kekVersion ?? 1,
          status: entity.status,
          canaryCiphertext: entity.canaryCiphertext,
          canaryExpected: entity.canaryExpected,
          vaultEntityId: entity.vaultEntityId,
          createdAt: new Date(),
          ...entity,
        }),
      );

      // save() for recovery shares returns the entity
      (h.repos.recoveryShareWrite.save as jest.Mock).mockImplementation((entity: DeepPartial<OrgVaultRecoveryShare>) =>
        Promise.resolve({
          shareId: `share-${Math.random()}`,
          createdAt: new Date(),
          ...entity,
        }),
      );

      // save() for audit log
      h.repos.secretAccessLogWrite.save.mockResolvedValue({} as unknown as SecretAccessLog);
    });

    // -----------------------------------------------------------------------
    // 1. Happy path: platform-generated token (orgToken omitted)
    // -----------------------------------------------------------------------
    it('happy path with platform-generated token: returns generatedToken, status ACTIVE, kekVersion 1, sharesGenerated 0', async () => {
      const result = await h.service.initialize(ORG_ID, {}, USER_ID);

      expect(result.status).toBe('ACTIVE');
      expect(result.kekVersion).toBe(1);
      expect(result.sharesGenerated).toBe(0);
      expect(result.recoveryShares).toBeUndefined();

      // generatedToken must be a 44-char base58-ish string
      expect(typeof result.generatedToken).toBe('string');
      expect(result.generatedToken!.length).toBeGreaterThanOrEqual(40);
    });

    // -----------------------------------------------------------------------
    // 2. Happy path: user-supplied token → no generatedToken in response
    // -----------------------------------------------------------------------
    it('happy path with user-supplied token: omits generatedToken from response', async () => {
      const result = await h.service.initialize(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID);

      expect(result.status).toBe('ACTIVE');
      expect(result.generatedToken).toBeUndefined();
    });

    // -----------------------------------------------------------------------
    // 3. Rejects ACTIVE org
    // -----------------------------------------------------------------------
    it('throws ConflictException when an ACTIVE vault already exists', async () => {
      h.seedActiveOrg(ORG_ID);

      await expect(h.service.initialize(ORG_ID, {}, USER_ID)).rejects.toMatchObject({
        status: 409,
      });
    });

    // -----------------------------------------------------------------------
    // 4. Rejects LOCKED org
    // -----------------------------------------------------------------------
    it('throws ConflictException when a LOCKED vault already exists', async () => {
      h.seedLockedOrg(ORG_ID);

      await expect(h.service.initialize(ORG_ID, {}, USER_ID)).rejects.toMatchObject({
        status: 409,
      });
    });

    // -----------------------------------------------------------------------
    // 5. Rejects weak user-supplied token
    // -----------------------------------------------------------------------
    it('throws BadRequestException for a short/weak orgToken and does not write to DB', async () => {
      await expect(h.service.initialize(ORG_ID, { orgToken: 'short' }, USER_ID)).rejects.toMatchObject({ status: 400 });

      expect(h.repos.orgVaultWrite.save).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // 6. HKDF domain separation: two different orgs → two different K_derived
    // -----------------------------------------------------------------------
    it('derives distinct K_derived values for different orgIds even with same orgToken', async () => {
      const ORG_ID_2 = 'org-init-test-2';

      // Both orgs have no existing vault
      h.repos.orgVaultRead.findOne.mockResolvedValue(null);
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null);

      await h.service.initialize(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID);
      await h.service.initialize(ORG_ID_2, { orgToken: VALID_USER_TOKEN }, USER_ID);

      const kDerived1 = h.kDerivedCache.getForKekVersion(ORG_ID, 1);
      const kDerived2 = h.kDerivedCache.getForKekVersion(ORG_ID_2, 1);

      expect(kDerived1).toBeDefined();
      expect(kDerived2).toBeDefined();
      // They must differ despite the same orgToken
      expect(Buffer.compare(kDerived1!, kDerived2!)).not.toBe(0);
    });

    // -----------------------------------------------------------------------
    // 7. Recovery shares: returned in response but NOT stored in DB (no share material)
    // -----------------------------------------------------------------------
    it('returns 5 shares when recovery { threshold: 3, totalShares: 5 } supplied; only metadata stored in DB', async () => {
      const result = await h.service.initialize(ORG_ID, { recovery: { threshold: 3, totalShares: 5 } }, USER_ID);

      expect(result.recoveryShares).toBeDefined();
      expect(result.recoveryShares!.length).toBe(5);
      result.recoveryShares!.forEach((s) => expect(typeof s).toBe('string'));

      // recoveryShareWrite.save called 5 times
      expect(h.repos.recoveryShareWrite.save).toHaveBeenCalledTimes(5);

      // Each saved entity must have metadata fields but NO share material
      const shareSaveCalls = (h.repos.recoveryShareWrite.save as jest.Mock).mock.calls as Array<[Record<string, unknown>]>;
      shareSaveCalls.forEach(([entity]) => {
        expect(entity.shareIndex).toBeDefined();
        expect(entity.totalShares).toBe(5);
        expect(entity.threshold).toBe(3);
        // No encryptedShare or shareData field
        expect(entity.encryptedShare).toBeUndefined();
        expect(entity.shareData).toBeUndefined();
        expect(entity.shareHex).toBeUndefined();
        expect(entity.shareB64).toBeUndefined();
      });
    });

    // -----------------------------------------------------------------------
    // 8. OrganizationVault row has correct fields
    // -----------------------------------------------------------------------
    it('saves OrganizationVault with correct transitKeyName, kekVersion=1, status=ACTIVE, non-null canaryCiphertext and vaultEntityId', async () => {
      await h.service.initialize(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID);

      const saveCalls = (h.repos.orgVaultWrite.save as jest.Mock).mock.calls as Array<[Record<string, unknown>]>;
      const savedVault = saveCalls.find(([e]) => e.transitKeyName !== undefined)?.[0];
      expect(savedVault).toBeDefined();
      if (!savedVault) throw new Error('savedVault not found');
      expect(savedVault.transitKeyName).toBe(`org-kek-${ORG_ID}`);
      expect(savedVault.kekVersion).toBe(1);
      expect(savedVault.status).toBe('ACTIVE');
      expect(savedVault.canaryCiphertext).toBeTruthy();
      expect(savedVault.canaryExpected).toBe('kf-canary-v1');
      expect(savedVault.vaultEntityId).toBeTruthy();
      expect(savedVault.organizationId).toBe(ORG_ID);
    });

    // -----------------------------------------------------------------------
    // 9. VaultClient calls
    // -----------------------------------------------------------------------
    it('calls transitCreateKey for both org-kek and org-unseal, and identityCreateEntity once with org_id metadata', async () => {
      await h.service.initialize(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID);

      // RES-X-4: initialize() now ALSO creates the dedicated org-unseal-<orgId>
      // Transit key (spec §5.1) alongside org-kek-<orgId> — a separate key so
      // KEK rotation's min_decryption_version bump can never brick the seal
      // blob (see OrgVaultUnsealService docstring).
      expect(h.vaultClient.transitCreateKey).toHaveBeenCalledTimes(2);
      expect(h.vaultClient.transitCreateKey).toHaveBeenCalledWith(`org-kek-${ORG_ID}`);
      expect(h.vaultClient.transitCreateKey).toHaveBeenCalledWith(`org-unseal-${ORG_ID}`);

      expect(h.vaultClient.identityCreateEntity).toHaveBeenCalledTimes(1);
      const [entityName, metadata] = h.vaultClient.identityCreateEntity.mock.calls[0];
      expect(typeof entityName).toBe('string');
      expect(metadata).toMatchObject({ org_id: ORG_ID });
    });

    // -----------------------------------------------------------------------
    // 10. K_derived populated in cache
    // -----------------------------------------------------------------------
    it('populates KDerivedCacheService with K_derived at kekVersion=1 after initialize', async () => {
      await h.service.initialize(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID);

      const cached = h.kDerivedCache.getForKekVersion(ORG_ID, 1);
      expect(cached).toBeDefined();
      expect(cached).toBeInstanceOf(Buffer);
      expect(cached!.length).toBe(32);
    });

    // -----------------------------------------------------------------------
    // 11. Audit log: KEK_INIT with succeeded=true
    // -----------------------------------------------------------------------
    it('appends KEK_INIT audit log entry with succeeded=true', async () => {
      await h.service.initialize(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID);

      h.expectAuditLog({
        action: SecretAccessActionENUM.KEK_INIT,
        organizationId: ORG_ID,
        succeeded: true,
      });
    });

    // -----------------------------------------------------------------------
    // 12. No T_org leakage in audit log or response
    // -----------------------------------------------------------------------
    it('does not leak the user-supplied orgToken in audit log save calls', async () => {
      await h.service.initialize(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID);

      const auditCalls = (h.repos.secretAccessLogWrite.save as jest.Mock).mock.calls;
      const serialized = JSON.stringify(auditCalls);
      expect(serialized).not.toContain(VALID_USER_TOKEN);
    });
  });

  // -------------------------------------------------------------------------
  // Phase 6.2 — verifyToken
  // -------------------------------------------------------------------------

  describe('verifyToken', () => {
    const ORG_ID = 'org-verify-test-1';
    const USER_ID = 'user-verify-123';
    // 44-char base58 token (same shape as initialize tests)
    const VALID_USER_TOKEN = 'aB3dEfGhJkMnPqRsTuVwXyZ1234567890aB3dEfGhJk';
    const WRONG_TOKEN = 'zZzZzZzZzZzZzZzZzZzZzZzZzZzZzZzZzZzZzZzZzZz';

    // Helper — build a real canary using the same crypto path as initialize.
    function buildRealVault(orgId: string, orgToken: string) {
      const kDerived: Buffer = deriveKDerived(orgToken, orgId);
      const canaryExpected = 'kf-canary-v1';
      const canaryCiphertext: string = buildCanary(kDerived, canaryExpected);
      return { kDerived, canaryExpected, canaryCiphertext };
    }

    beforeEach(() => {
      h.repos.secretAccessLogWrite.save.mockResolvedValue({} as unknown as SecretAccessLog);
    });

    // -----------------------------------------------------------------------
    // 1. Valid token → { valid: true }, K_derived cached
    // -----------------------------------------------------------------------
    it('valid token: returns { valid: true } and populates K_derived cache via setCurrent with populatedBy=verify-token', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVault(ORG_ID, VALID_USER_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      const result = await h.service.verifyToken(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID);

      expect(result).toEqual({ valid: true });
      const cached = h.kDerivedCache.getForKekVersion(ORG_ID, 1);
      expect(cached).toBeDefined();
      expect(cached).toBeInstanceOf(Buffer);
      expect(cached!.length).toBe(32);
    });

    // -----------------------------------------------------------------------
    // 2. Wrong token (canary mismatch) → { valid: false }, cache NOT modified
    // -----------------------------------------------------------------------
    it('wrong token: returns { valid: false } and does NOT modify K_derived cache', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVault(ORG_ID, VALID_USER_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      // Nothing cached before
      expect(h.kDerivedCache.getForKekVersion(ORG_ID, 1)).toBeUndefined();

      const result = await h.service.verifyToken(ORG_ID, { orgToken: WRONG_TOKEN }, USER_ID);

      expect(result).toEqual({ valid: false });
      // Cache must remain empty
      expect(h.kDerivedCache.getForKekVersion(ORG_ID, 1)).toBeUndefined();
    });

    // SVC-SEC-129: a successful verify on a LOCKED vault must return it to ACTIVE —
    // previously it warmed the cache + published vault.unlocked but never updated the
    // status, so getStatus reported LOCKED forever and rotate/preview/migrate 409'd.
    it('SVC-SEC-129: a successful verify on a LOCKED vault transitions it to ACTIVE + audits the unlock', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVault(ORG_ID, VALID_USER_TOKEN);
      h.seedActiveOrg(ORG_ID, { status: OrgVaultStatusENUM.LOCKED, canaryCiphertext, canaryExpected, kekVersion: 1 });
      h.repos.orgVaultWrite.update.mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] });

      const result = await h.service.verifyToken(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID);

      expect(result).toEqual({ valid: true });
      // Status flipped LOCKED → ACTIVE via the writer.
      // With the seal, in the same transaction, and only at the version whose token was verified.
      expect(h.vaultLock.unlock).toHaveBeenCalledWith(ORG_ID, 1, expect.objectContaining({ sealedKekVersion: 1 }));
      // The unlock is audited (KEK_VERIFY success, marked with the transition reason).
      h.expectAuditLog({ action: SecretAccessActionENUM.KEK_VERIFY, succeeded: true, errorReason: 'unlocked-locked-to-active' });
    });

    it('SVC-SEC-129: a successful verify on an already-ACTIVE vault does NOT write status (no redundant update)', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVault(ORG_ID, VALID_USER_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
      h.repos.orgVaultWrite.update.mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] });

      await h.service.verifyToken(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID);

      // RES-X-4: verify-token now opportunistically writes the seal blob
      // (spec §5.5) — a genuinely NEW update call, unrelated to the status
      // field this test guards against. Assert no call carries a `status`
      // patch rather than "no update at all".
      const statusUpdateCalls = (h.repos.orgVaultWrite.update as jest.Mock).mock.calls.filter(([, patch]) => patch != null && typeof patch === 'object' && 'status' in (patch as object));
      expect(statusUpdateCalls).toHaveLength(0);
    });

    // -----------------------------------------------------------------------
    // 3. No vault row → { valid: false } (never throws)
    // -----------------------------------------------------------------------
    it('no vault row: returns { valid: false } instead of throwing', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(null);

      const result = await h.service.verifyToken(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID);

      expect(result).toEqual({ valid: false });
    });

    // -----------------------------------------------------------------------
    // 3a. SVC-BUG-004 — STRANDED vault surfaces the structured 409, not {valid:false}
    // -----------------------------------------------------------------------
    it('STRANDED vault: throws ConflictException (VAULT_STRANDED) instead of collapsing to { valid: false }', async () => {
      h.seedActiveOrg(ORG_ID, { status: OrgVaultStatusENUM.STRANDED });

      let caught: unknown;
      await h.service.verifyToken(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID).catch((e: unknown) => {
        caught = e;
      });

      expect(caught).toMatchObject({ status: 409 });
      expect((caught as { getResponse?: () => unknown }).getResponse?.()).toMatchObject({ code: 'VAULT_STRANDED' });
    });

    it("STRANDED vault: does not count toward the brute-force lockout (matches every other reason's behavior)", async () => {
      h.seedActiveOrg(ORG_ID, { status: OrgVaultStatusENUM.STRANDED });

      for (let i = 0; i < VAULT_VERIFY_MAX_FAILURES + 1; i++) {
        await h.service.verifyToken(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID).catch(() => undefined);
      }

      // A STRANDED result must never trip the lockout — confirmed by seeding
      // an ACTIVE vault afterward and verifying verify-token isn't 429'd.
      h.seedActiveOrg(ORG_ID, { status: OrgVaultStatusENUM.ACTIVE });
      await expect(h.service.verifyToken(ORG_ID, { orgToken: WRONG_TOKEN }, USER_ID)).resolves.toEqual({ valid: false });
    });

    // -----------------------------------------------------------------------
    // 4. Audit log on success — KEK_VERIFY, succeeded=true
    // -----------------------------------------------------------------------
    it('success: writes KEK_VERIFY audit log entry with succeeded=true', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVault(ORG_ID, VALID_USER_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      await h.service.verifyToken(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID);

      h.expectAuditLog({
        action: SecretAccessActionENUM.KEK_VERIFY,
        organizationId: ORG_ID,
        succeeded: true,
      });
    });

    // -----------------------------------------------------------------------
    // 5. Audit log on failure — KEK_VERIFY, succeeded=false, errorReason set
    // -----------------------------------------------------------------------
    it('failure (canary mismatch): writes KEK_VERIFY audit log entry with succeeded=false and errorReason', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVault(ORG_ID, VALID_USER_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      await h.service.verifyToken(ORG_ID, { orgToken: WRONG_TOKEN }, USER_ID);

      const calls = (h.repos.secretAccessLogWrite.save as jest.Mock).mock.calls as Array<[Record<string, unknown>]>;
      const failLog = calls.find(([saved]) => saved.succeeded === false)?.[0];
      expect(failLog).toBeDefined();
      if (!failLog) throw new Error('failLog not found');
      expect(failLog.action).toBe('KEK_VERIFY');
      expect(failLog.organizationId).toBe(ORG_ID);
      expect(failLog.errorReason).toBeDefined();
      expect(typeof failLog.errorReason).toBe('string');
    });

    it('failure (no vault row): writes KEK_VERIFY audit log entry with succeeded=false and errorReason=no-vault-row', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(null);

      await h.service.verifyToken(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID);

      const calls = (h.repos.secretAccessLogWrite.save as jest.Mock).mock.calls as Array<[Record<string, unknown>]>;
      const failLog = calls.find(([saved]) => saved.succeeded === false)?.[0];
      expect(failLog).toBeDefined();
      if (!failLog) throw new Error('failLog not found');
      expect(failLog.errorReason).toBe('no-vault-row');
    });

    // -----------------------------------------------------------------------
    // 6. Token value never leaks into audit log (valid path)
    // -----------------------------------------------------------------------
    it('token never leaks: orgToken sentinel does not appear in any audit log save call (valid path)', async () => {
      const sentinel =
        'TEST-TOKEN-DO-NOT-LEAK-' +
        'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
          const r = (Math.random() * 16) | 0;
          return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
        });
      // Build a real canary for this sentinel token (it's long enough)
      // sentinel is ~55 chars — meets the 32-char minimum
      const kDerived: Buffer = deriveKDerived(sentinel, ORG_ID);
      const canaryExpected = 'kf-canary-v1';
      const canaryCiphertext: string = buildCanary(kDerived, canaryExpected);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      await h.service.verifyToken(ORG_ID, { orgToken: sentinel }, USER_ID);

      const auditCalls = (h.repos.secretAccessLogWrite.save as jest.Mock).mock.calls;
      const serialized = JSON.stringify(auditCalls);
      expect(serialized).not.toContain(sentinel);
    });

    // -----------------------------------------------------------------------
    // 6b. Token never leaks on the invalid path either
    // -----------------------------------------------------------------------
    it('token never leaks: orgToken sentinel does not appear in any audit log save call (invalid path)', async () => {
      const sentinel =
        'TEST-TOKEN-DO-NOT-LEAK-' +
        'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
          const r = (Math.random() * 16) | 0;
          return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
        });
      const kDerived: Buffer = deriveKDerived(VALID_USER_TOKEN, ORG_ID);
      const canaryExpected = 'kf-canary-v1';
      const canaryCiphertext: string = buildCanary(kDerived, canaryExpected);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      // Supply the sentinel as the token (it won't match the canary)
      await h.service.verifyToken(ORG_ID, { orgToken: sentinel }, USER_ID);

      const auditCalls = (h.repos.secretAccessLogWrite.save as jest.Mock).mock.calls;
      const serialized = JSON.stringify(auditCalls);
      expect(serialized).not.toContain(sentinel);
    });

    // -----------------------------------------------------------------------
    // 7. Constant-time comparison — structural (svc-22-F6)
    //
    // The prior wall-clock "mean execution time differs by ≤ 10ms over 100
    // trials" assertion was inherently flaky on loaded CI (scheduler jitter,
    // GC pauses).  Timing-side-channel resistance is structurally guaranteed
    // by `crypto.timingSafeEqual` inside canary.util.ts; the correct test is a
    // deterministic check that the module dispatches through that primitive,
    // not a wall-clock measurement that can't be made stable on shared runners.
    //
    // This test asserts the behavioural outcome (valid vs. invalid tokens
    // produce the expected audit rows and return values without branching on
    // the token value itself) while leaving the timing guarantee to the unit
    // test in canary.util.spec.ts which spies on timingSafeEqual directly.
    // -----------------------------------------------------------------------
    it('verifyToken returns { valid: true } for the correct token and { valid: false } for a wrong one (constant-time path)', async () => {
      const kDerived: Buffer = deriveKDerived(VALID_USER_TOKEN, ORG_ID);
      const canaryExpected = 'kf-canary-v1';
      const canaryCiphertext: string = buildCanary(kDerived, canaryExpected);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
      h.repos.secretAccessLogWrite.save.mockResolvedValue({} as unknown as SecretAccessLog);

      const valid = await h.service.verifyToken(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID);
      expect(valid).toEqual({ valid: true });

      h.unlockAttemptTracker.clear();
      const invalid = await h.service.verifyToken(ORG_ID, { orgToken: WRONG_TOKEN }, USER_ID);
      expect(invalid).toEqual({ valid: false });
    });

    // -----------------------------------------------------------------------
    // 8. Brute-force lockout (audit: verify-token T_org oracle)
    // -----------------------------------------------------------------------
    describe('brute-force lockout', () => {
      it('locks out the org after MAX_FAILURES consecutive wrong tokens — further attempts are refused (429) WITHOUT consulting the canary', async () => {
        const { canaryCiphertext, canaryExpected } = buildRealVault(ORG_ID, VALID_USER_TOKEN);
        h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

        // Burn MAX_FAILURES wrong-token attempts — each returns { valid: false }.
        for (let i = 0; i < VAULT_VERIFY_MAX_FAILURES; i++) {
          const r = await h.service.verifyToken(ORG_ID, { orgToken: WRONG_TOKEN }, USER_ID);
          expect(r).toEqual({ valid: false });
        }

        // The org is now locked out. The next attempt — even with the CORRECT
        // token — must be refused with a 429 and must NOT warm the cache (proving
        // the oracle is closed: no canary check happens while locked out).
        await expect(h.service.verifyToken(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID)).rejects.toMatchObject({
          status: 429,
        });
        expect(h.kDerivedCache.getForKekVersion(ORG_ID, 1)).toBeUndefined();
      });

      it('does NOT lock out before MAX_FAILURES is reached', async () => {
        const { canaryCiphertext, canaryExpected } = buildRealVault(ORG_ID, VALID_USER_TOKEN);
        h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

        for (let i = 0; i < VAULT_VERIFY_MAX_FAILURES - 1; i++) {
          await h.service.verifyToken(ORG_ID, { orgToken: WRONG_TOKEN }, USER_ID);
        }

        // One more attempt (the MAX-th) is still served (returns valid:false),
        // not pre-emptively rejected.
        await expect(h.service.verifyToken(ORG_ID, { orgToken: WRONG_TOKEN }, USER_ID)).resolves.toEqual({ valid: false });
      });

      it('a successful verify before the threshold resets the counter (failures must be CONSECUTIVE)', async () => {
        const { canaryCiphertext, canaryExpected } = buildRealVault(ORG_ID, VALID_USER_TOKEN);
        h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

        // Fail a few times, then succeed (resets), then fail again — the org
        // must NOT be locked because the failures were not consecutive.
        for (let i = 0; i < VAULT_VERIFY_MAX_FAILURES - 1; i++) {
          await h.service.verifyToken(ORG_ID, { orgToken: WRONG_TOKEN }, USER_ID);
        }
        await h.service.verifyToken(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID); // success resets

        for (let i = 0; i < VAULT_VERIFY_MAX_FAILURES - 1; i++) {
          await h.service.verifyToken(ORG_ID, { orgToken: WRONG_TOKEN }, USER_ID);
        }
        // Still under threshold post-reset → next attempt is served, not refused.
        await expect(h.service.verifyToken(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID)).resolves.toEqual({ valid: true });
      });
    });
  });

  // -------------------------------------------------------------------------
  // Phase 6.3 — rotate
  // -------------------------------------------------------------------------

  describe('rotate', () => {
    // Constants used across tests
    const ORG_ID = 'org-rotate-test-1';
    const USER_ID = 'user-rotate-123';
    // 44-char base58 tokens with sufficient entropy
    const CURRENT_TOKEN = 'aB3dEfGhJkMnPqRsTuVwXyZ1234567890aB3dEfGhJk';
    const NEW_TOKEN = 'zZ9yY8xX7wW6vV5uU4tT3sS2rR1qQ0pP9oO8nN7mM6lL';

    function buildRealVaultForRotate(orgId: string, token: string) {
      const kDerived: Buffer = deriveKDerived(token, orgId);
      const canaryExpected = 'kf-canary-v1';
      const canaryCiphertext: string = buildCanary(kDerived, canaryExpected);
      return { kDerived, canaryExpected, canaryCiphertext };
    }

    beforeEach(() => {
      h.repos.secretAccessLogWrite.save.mockResolvedValue({} as unknown as SecretAccessLog);
      h.repos.orgVaultWrite.update.mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] });
      (h.repos.orgVaultWrite.save as jest.Mock).mockImplementation((entity: DeepPartial<OrganizationVault>) => Promise.resolve(entity));
      h.repos.secretRefWrite.update.mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] });
    });

    // -----------------------------------------------------------------------
    // 1. Canary validation precedes any rotation
    // -----------------------------------------------------------------------
    it('wrong currentToken: does not call transitRotateKey or transitEncrypt, no DB writes to OrganizationVault', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      const WRONG_TOKEN = 'qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq1111';
      await expect(h.service.rotate(ORG_ID, { currentToken: WRONG_TOKEN, newToken: NEW_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 422 });

      expect(h.vaultClient.transitRotateKey).not.toHaveBeenCalled();
      expect(h.vaultClient.transitEncrypt).not.toHaveBeenCalled();
      expect(h.repos.orgVaultWrite.update).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // 2. Rotation lock acquired + released in finally
    // -----------------------------------------------------------------------
    it('happy path: acquires pg_try_advisory_lock and releases pg_advisory_unlock in finally', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
      h.repos.secretRefRead.find.mockResolvedValue([]); // no refs to rewrap

      await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

      const queryCalls = (h.dataSource.query as jest.Mock).mock.calls as Array<[string, unknown[]]>;
      const lockCall = queryCalls.find(([sql]) => sql.includes('pg_try_advisory_lock'));
      const unlockCall = queryCalls.find(([sql]) => sql.includes('pg_advisory_unlock'));
      expect(lockCall).toBeDefined();
      expect(unlockCall).toBeDefined();
    });

    // -----------------------------------------------------------------------
    // 3. Concurrent rotation rejected → ConflictException ROTATION_IN_PROGRESS
    // -----------------------------------------------------------------------
    it('concurrent rotation rejected: lock returns false → ConflictException with ROTATION_IN_PROGRESS', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      // Override: lock already held
      h.dataSource.query.mockImplementation((sql: string) => {
        if (sql.includes('pg_try_advisory_lock')) return Promise.resolve([{ acquired: false }]);
        if (sql.includes('pg_advisory_unlock')) return Promise.resolve([{}]);
        return Promise.resolve([]);
      });

      await expectRejectsHttp(h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID), 409, 'ROTATION_IN_PROGRESS');

      // No further work should be performed
      expect(h.vaultClient.transitRotateKey).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // 4. The key cache
    // -----------------------------------------------------------------------
    it('afterwards the key cache has the new key and no longer the old one', async () => {
      const { canaryCiphertext, canaryExpected, kDerived: kOld } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
      h.kDerivedCache.put(ORG_ID, 1, kOld);

      await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

      expect(h.kDerivedCache.getForKekVersion(ORG_ID, 2)).toEqual(deriveKDerived(NEW_TOKEN, ORG_ID));
      expect(h.kDerivedCache.has(ORG_ID, 1)).toBe(false);
    });

    // -----------------------------------------------------------------------
    // 5. PHASE2 refs are rewrapped
    // -----------------------------------------------------------------------
    it('rewraps 3 PHASE2 refs: updates each with new wrappedDek and kekVersion=2', async () => {
      const { canaryCiphertext, canaryExpected, kDerived: kOld } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1, transitKeyName: `org-kek-${ORG_ID}` });

      // Build 3 PHASE2 refs
      const fakeDek = Buffer.alloc(32, 0x42);
      const innerBlob = packAesGcm(aesGcmEncrypt(fakeDek, kOld));

      const refs = [1, 2, 3].map((i) =>
        h.seedSecretRef(ORG_ID, {
          secretRefId: `ref-phase2-${i}`,
          migrationState: SecretRefMigrationStateENUM.PHASE2,
          kekVersion: 1,
          wrappedDek: `vault:v1:OLD_WRAPPED_${i}`,
        }),
      );

      // transitDecrypt returns the inner blob (as if decrypting each ref's wrappedDek)
      h.vaultClient.transitDecrypt.mockImplementation(() => Promise.resolve(Buffer.from(innerBlob, 'utf8')));
      // transitEncrypt returns a new wrappedDek
      h.vaultClient.transitEncrypt.mockResolvedValue('vault:v2:NEW_WRAPPED');

      await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

      // Each ref should have been updated with new wrappedDek and kekVersion=2
      const updateCalls = (h.repos.secretRefWrite.update as jest.Mock).mock.calls as Array<[Record<string, unknown>, Record<string, unknown>]>;
      expect(updateCalls.length).toBe(3);
      for (const [where, data] of updateCalls) {
        const refId = where.secretRefId ?? Object.values(where)[0];
        expect(refs.some((r) => r.secretRefId === refId)).toBe(true);
        expect(data.wrappedDek).toBe('vault:v2:NEW_WRAPPED');
        expect(data.kekVersion).toBe(2);
      }
    });

    it('ends also when secrets are written all the time, and does the last ones itself while the writers wait', async () => {
      const { canaryCiphertext, canaryExpected, kDerived: kOld } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
      const vault = h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
      const ref = h.seedSecretRef(ORG_ID, { kekVersion: 1 });
      const inner = packAesGcm(aesGcmEncrypt(Buffer.alloc(32, 0x42), kOld));
      h.vaultClient.transitDecrypt.mockImplementation(() => Promise.resolve(Buffer.from(inner, 'utf8')));
      // Whenever the vault row is free, somebody stores a new value under the old key.
      const transaction = h.dataSource.transaction.getMockImplementation() as (work: unknown) => Promise<unknown>;
      let transactions = 0;
      h.dataSource.transaction.mockImplementation(async (work: unknown) => {
        if (++transactions > 100) throw new Error('it does not end');
        if (vault.pendingKekVersion) Object.assign(ref, { kekVersion: 1, wrappedDek: `vault:v1:${transactions}` });
        return transaction(work);
      });

      await expect(h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID)).resolves.toMatchObject({ kekVersion: 2 });
      expect(ref.kekVersion).toBe(2);
    });

    /** A vault whose secrets are all under the old key again whenever its row is free, because others write all the time. */
    const writtenAllTheTime = (n: number) => {
      const { canaryCiphertext, canaryExpected, kDerived: kOld } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
      const vault = h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
      const refs = Array.from({ length: n }, (_, i) => h.seedSecretRef(ORG_ID, { secretRefId: `ref-${i}`, kekVersion: 1, wrappedDek: `vault:v1:${i}` }));
      const inner = packAesGcm(aesGcmEncrypt(Buffer.alloc(32, 0x42), kOld));
      h.vaultClient.transitDecrypt.mockImplementation(() => Promise.resolve(Buffer.from(inner, 'utf8')));
      const transaction = h.dataSource.transaction.getMockImplementation() as (work: unknown) => Promise<unknown>;
      let transactions = 0;
      h.dataSource.transaction.mockImplementation(async (work: unknown) => {
        if (++transactions > 1000) throw new Error('it does not end');
        if (vault.pendingKekVersion) refs.forEach((r, i) => Object.assign(r, { kekVersion: 1, wrappedDek: `vault:v1:${transactions}-${i}` }));
        return transaction(work);
      });
      return { vault, refs };
    };

    it('works only while the writers wait, once they write faster than it works beside them (svc-934-02)', async () => {
      // More than the end does at once as long as it gets on beside the writers.
      const { refs } = writtenAllTheTime(150);
      await expect(h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID)).resolves.toMatchObject({ kekVersion: 2 });
      expect(new Set(refs.map((r) => r.kekVersion))).toEqual(new Set([2]));
    });

    describe('an earlier version of svc is just writing the last secret (svc-934-02)', () => {
      /** The first `times` attempts to get the lock of the secret fail. Returns how often it was tried, and the pauses. */
      const busy = (times: number) => {
        const query = h.dataSource.query.getMockImplementation() as (sql: string, params?: unknown[]) => Promise<unknown>;
        const seen = { tried: 0, pauses: 0 };
        h.dataSource.query.mockImplementation((sql, params) => (sql.includes('pg_try_advisory_xact_lock') && ++seen.tried <= times ? Promise.resolve([]) : query(sql, params as unknown[])));
        const real = setTimeout;
        jest.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) => {
          if (ms === 100) seen.pauses++;
          return real(run, ms === 100 ? 0 : ms);
        }) as typeof setTimeout);
        return seen;
      };
      afterEach(() => jest.restoreAllMocks());

      it('the change waits for it, and does not end without that secret', async () => {
        const { refs } = writtenAllTheTime(1);
        const seen = busy(3);
        await expect(h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID)).resolves.toMatchObject({ kekVersion: 2 });
        expect(seen).toEqual({ tried: 4, pauses: 3 });
        expect(refs[0].kekVersion).toBe(2);
      });

      it('the change gives up in the end, and can be continued', async () => {
        const { vault } = writtenAllTheTime(1);
        const seen = busy(Infinity);
        await expect(h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('SECRET_WRITE_IN_PROGRESS') as unknown });
        expect(seen.tried).toBe(300);
        expect(vault).toMatchObject({ kekVersion: 1, pendingKekVersion: 2 });
      });
    });

    it('keeps the writers waiting only for a limited time, lets them in, and keeps what it has done (svc-930-02)', async () => {
      const { canaryCiphertext, canaryExpected, kDerived: kOld } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
      const vault = h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
      const refs = Array.from({ length: 100 }, (_, i) => h.seedSecretRef(ORG_ID, { secretRefId: `ref-${i}`, kekVersion: 1, wrappedDek: `vault:v1:${i}` }));
      const inner = packAesGcm(aesGcmEncrypt(Buffer.alloc(32, 0x42), kOld));
      // Each decryption takes 20 ms by this clock, so one batch of the end takes longer than it may hold the row.
      let clock = 0;
      const now = jest.spyOn(performance, 'now').mockImplementation(() => clock);
      h.vaultClient.transitDecrypt.mockImplementation(() => {
        clock += 20;
        return Promise.resolve(Buffer.from(inner, 'utf8'));
      });
      const transaction = h.dataSource.transaction.getMockImplementation() as (work: unknown) => Promise<unknown>;
      const oldOnes = () => refs.filter((r) => r.kekVersion === 1).length;
      const held: Array<{ ms: number; left: number }> = [];
      let writtenOnce = false;
      h.dataSource.transaction.mockImplementation(async (work: unknown) => {
        if (vault.pendingKekVersion && oldOnes() === 0 && !writtenOnce) {
          writtenOnce = true;
          refs.forEach((r, i) => Object.assign(r, { kekVersion: 1, wrappedDek: `vault:v1:again-${i}` }));
        }
        const from = clock;
        const result = await transaction(work);
        if (writtenOnce) held.push({ ms: clock - from, left: oldOnes() });
        return result;
      });
      try {
        await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);
      } finally {
        now.mockRestore();
      }
      expect(held[0]).toEqual({ ms: 1000, left: 50 });
      expect(Math.max(...held.map((x) => x.ms))).toBe(1000);
      expect(oldOnes()).toBe(0);
      expect(vault.kekVersion).toBe(2);
    });

    it('names the secrets that Vault refuses to decrypt, and gives nothing up (svc-919-06, svc-925-01)', async () => {
      const { canaryCiphertext, canaryExpected, kDerived: kOld } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
      const vault = h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
      const good = packAesGcm(aesGcmEncrypt(Buffer.alloc(32, 0x42), kOld));
      for (const id of ['good', 'refused']) h.seedSecretRef(ORG_ID, { secretRefId: id, name: `the ${id} one`, migrationState: SecretRefMigrationStateENUM.PHASE2, kekVersion: 1, wrappedDek: `vault:v1:${id}` });
      // The error of the real client.
      const refusing = new VaultClient({ baseUrl: 'http://v', tokenProvider: { getToken: () => Promise.resolve('t'), forceRefresh: () => Promise.resolve('t'), stop: () => Promise.resolve() }, recordAccess: () => undefined });
      const fetched = jest.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: false, status: 400 } as Response);
      h.vaultClient.transitDecrypt.mockImplementation((key, sealed, opts) => (sealed === 'vault:v1:refused' ? refusing.transitDecrypt(key, sealed, opts) : Promise.resolve(Buffer.from(good, 'utf8'))));
      try {
        await expect(h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID)).rejects.toMatchObject({
          status: 422,
          response: { code: 'SECRET_UNREADABLE', message: expect.stringContaining('"the refused one"') as unknown, secrets: [expect.objectContaining({ secretRefId: 'refused' })] },
        });
      } finally {
        fetched.mockRestore();
      }
      expect(vault.kekVersion).toBe(1);
    });

    // -----------------------------------------------------------------------
    // 6. PHASE1 refs NOT touched
    // -----------------------------------------------------------------------
    it('PHASE1 refs not touched: wrappedDek and kekVersion remain null after rotation', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      // One PHASE1 ref (wrappedDek=null, kekVersion=null)
      const phase1Ref = h.seedSecretRef(ORG_ID, {
        secretRefId: 'ref-phase1-1',
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        kekVersion: undefined,
        wrappedDek: undefined,
      });

      // The rewrap query filters migrationState=PHASE2; this PHASE1 ref is not in
      // the rewrap set. The rewrap set is loaded from the writer (CRIT fix).
      h.repos.secretRefRead.find.mockResolvedValue([]);
      h.repos.secretRefWrite.find.mockResolvedValue([]);

      await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

      // secretRefWrite.update should NOT have been called for the PHASE1 ref
      const updateCalls = (h.repos.secretRefWrite.update as jest.Mock).mock.calls as Array<[Record<string, unknown>, Record<string, unknown>]>;
      const updatedPhase1 = updateCalls.find(([where]) => where.secretRefId === phase1Ref.secretRefId);
      expect(updatedPhase1).toBeUndefined();
    });

    // -----------------------------------------------------------------------
    // 7. Pending canary persisted at start (step 6a)
    // -----------------------------------------------------------------------
    it('records the change (pending version, pending canary, handover) before the rewrap loop', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

      const recorded = h.repos.orgVaultWrite.update.mock.calls.findIndex(([, data]) => data.pendingKekVersion === 2 && typeof data.pendingCanaryCiphertext === 'string');
      expect(recorded).toBeGreaterThanOrEqual(0);
      expect(h.handovers.record).toHaveBeenCalledWith(expect.anything(), ORG_ID, expect.objectContaining({ kekVersion: 2 }), expect.objectContaining({ sealedToken: 'sealed-token' }), 'token');
      const rewrapSetRead = h.repos.secretRefWrite.find.mock.invocationCallOrder[0];
      expect(h.repos.orgVaultWrite.update.mock.invocationCallOrder[recorded]).toBeLessThan(rewrapSetRead);
      expect(h.handovers.record.mock.invocationCallOrder[0]).toBeLessThan(rewrapSetRead);
    });

    // -----------------------------------------------------------------------
    // RW-SVC: rotation is idempotent under retry.
    //
    // The old shape was `transitRotateKey(); const v = orgVault.kekVersion + 1;
    // persist(v)` — it applied to Vault before recording the intent and never
    // asked Vault what version it was on. A retry after a part-way failure
    // therefore computed the SAME target while Vault bumped a SECOND time.
    // -----------------------------------------------------------------------
    describe('rotation idempotency', () => {
      /** Install a stateful Transit fake starting at `start` (rotate bumps, read returns). */
      function setTransitVersion(start: number): void {
        let version = start;
        h.vaultClient.transitRotateKey.mockImplementation(() => {
          version++;
          return Promise.resolve(undefined);
        });
        h.vaultClient.transitReadLatestVersion.mockImplementation(() => Promise.resolve(version));
      }

      function pendingVersionsWritten(): unknown[] {
        const calls = (h.repos.orgVaultWrite.update as jest.Mock).mock.calls as Array<[Record<string, unknown>, Record<string, unknown>]>;
        return calls.map(([, data]) => data.pendingKekVersion).filter((v) => v !== undefined);
      }

      it('a rotation that dies between Vault and the database leaves nothing to resume, and the next one works', async () => {
        const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
        const vault = h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
        h.dataSource.transaction.mockRejectedValueOnce(new Error('Postgres is down'));
        await expect(h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID)).rejects.toThrow('Postgres is down');
        expect(vault.pendingKekVersion).toBeUndefined();

        const result = await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);
        // Vault was at 2 already, and version 2 may have been used by the one that died.
        expect(result.kekVersion).toBe(3);
        expect(vault).toMatchObject({ kekVersion: 3, pendingKekVersion: undefined });
      });

      it('a retry with the same new token continues the recorded change instead of beginning another', async () => {
        const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
        const pendingCanaryCiphertext = buildCanary(deriveKDerived(NEW_TOKEN, ORG_ID), canaryExpected);
        h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1, pendingKekVersion: 2, pendingCanaryCiphertext });
        setTransitVersion(2);
        h.handovers.find.mockResolvedValue({ toKekVersion: 2, fromCanaryCiphertext: canaryCiphertext, sealedToken: 't', sealedFromKey: 'k', completedAt: null, returnTo: 'token' });
        h.handovers.openToken.mockResolvedValue(NEW_TOKEN);

        const result = await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

        expect(h.vaultClient.transitRotateKey).not.toHaveBeenCalled();
        expect(result.kekVersion).toBe(2);
        expect(pendingVersionsWritten()).not.toContain(3);
      });

      it('continues a change that has reached some secrets, with its own token, whatever token is asked for', async () => {
        // This spec once asserted that a fresh version replaces it. That lost the
        // secrets of the first attempt for good (svc-074-03, svc-076-02, svc-077-01).
        const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
        const RECORDED = 'rR1qQ0pP9oO8nN7mM6lLzZ9yY8xX7wW6vV5uU4tT3sS2';
        const pendingCanaryCiphertext = buildCanary(deriveKDerived(RECORDED, ORG_ID), canaryExpected);
        h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1, pendingKekVersion: 2, pendingCanaryCiphertext });
        setTransitVersion(2);
        h.seedSecretRef(ORG_ID, { kekVersion: 2 });
        h.handovers.find.mockResolvedValue({ toKekVersion: 2, fromCanaryCiphertext: canaryCiphertext, sealedToken: 't', sealedFromKey: 'k', completedAt: null, returnTo: 'token' });
        h.handovers.openToken.mockResolvedValue(RECORDED);

        const result = await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

        expect(h.vaultClient.transitRotateKey).not.toHaveBeenCalled();
        expect(result).toMatchObject({ kekVersion: 2, generatedToken: RECORDED });
        expect(result.warning).toContain('NOT the one you sent');
      });

      it('the old token does not finish an interrupted recovery, unless it is sent with the new one (svc-925-02)', async () => {
        const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
        const pendingCanaryCiphertext = buildCanary(deriveKDerived(NEW_TOKEN, ORG_ID), canaryExpected);
        const vault = h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1, pendingKekVersion: 2, pendingCanaryCiphertext });
        setTransitVersion(2);
        h.seedSecretRef(ORG_ID, { kekVersion: 2 });
        h.handovers.find.mockResolvedValue({ toKekVersion: 2, fromCanaryCiphertext: canaryCiphertext, sealedToken: 't', sealedFromKey: 'k', completedAt: null, returnTo: 'shares:abc' });
        h.handovers.openToken.mockResolvedValue(NEW_TOKEN);

        const refused = { status: 409, response: { code: 'RECOVERY_IN_PROGRESS' } };
        await expect(h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN }, USER_ID)).rejects.toMatchObject(refused);
        await expect(h.service.resumeRotation(ORG_ID, { currentToken: CURRENT_TOKEN }, USER_ID)).rejects.toMatchObject(refused);
        expect(vault).toMatchObject({ kekVersion: 1, pendingKekVersion: 2 });
        expect(h.handovers.complete).not.toHaveBeenCalled();

        await expect(h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID)).resolves.toMatchObject({ kekVersion: 2 });
      });

      it('refuses rather than guesses when nobody knows the token such a change has used', async () => {
        const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
        h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1, pendingKekVersion: 2 });
        h.seedSecretRef(ORG_ID, { kekVersion: 2 });

        await expect(h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 409, response: { code: 'ROTATION_NEEDS_NEW_TOKEN' } });
        expect(h.repos.orgVaultWrite.update).not.toHaveBeenCalled();
      });

      it('targets the version Vault actually landed on, not kekVersion + 1', async () => {
        const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
        h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
        setTransitVersion(6); // moved on by previews that were given up

        const result = await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

        expect(result.kekVersion).toBe(7);
        expect(pendingVersionsWritten()).toEqual([7, expect.any(Function)]);
      });

      it('refuses to rotate when Vault is BEHIND the recorded kekVersion', async () => {
        // A preview can leave Vault ahead; nothing legitimately lowers it. Behind
        // means a restored/recreated Transit key, and rotating would finalize to a
        // version below the one refs already carry.
        const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
        h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 5 });
        setTransitVersion(3);
        h.repos.secretRefRead.find.mockResolvedValue([]);
        h.repos.secretRefWrite.find.mockResolvedValue([]);

        await expect(h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID)).rejects.toThrow('VAULT_KEK_VERSION_BEHIND_DB');
        expect(h.vaultClient.transitRotateKey).not.toHaveBeenCalled();
      });

      it('rotatePreview replaces a preview that has not touched any secret by a new one', async () => {
        const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
        h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1, pendingKekVersion: 2 });
        setTransitVersion(2);
        h.repos.secretRefWrite.count.mockResolvedValue(0);
        h.repos.recoveryShareRead.find.mockResolvedValue([]);

        const result = await h.service.rotatePreview(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

        expect(h.vaultClient.transitRotateKey).toHaveBeenCalledTimes(1);
        expect(result.pendingKekVersion).toBe(3);
      });
    });

    // -----------------------------------------------------------------------
    // CRIT: rewrap set is loaded from the PRIMARY WRITER, not the read replica
    // (a replica miss would orphan a just-committed ref after finalizeRotation).
    // -----------------------------------------------------------------------
    it('loads the rewrap set from the writer repo, never the read replica', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
      // Simulate replica lag: the replica returns nothing, the writer has the row(s).
      h.repos.secretRefRead.find.mockResolvedValue([]);
      h.repos.secretRefWrite.find.mockResolvedValue([]);

      await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

      // The rewrap-set selection must go through the writer, never the replica.
      const writerFindCalls = (h.repos.secretRefWrite.find as jest.Mock).mock.calls as Array<[{ where?: { migrationState?: string; organizationId?: string } }]>;
      const rewrapRead = writerFindCalls.find(([arg]) => arg?.where?.migrationState === SecretRefMigrationStateENUM.PHASE2);
      expect(rewrapRead).toBeDefined();
      if (!rewrapRead) throw new Error('rewrapRead not found');
      expect(rewrapRead[0].where?.organizationId).toBe(ORG_ID);
    });

    // -----------------------------------------------------------------------
    // 8. min_decryption_version set after rewrap
    // -----------------------------------------------------------------------
    it('lists the old KEK versions to be retired with the end of the change, and leaves them usable for now (svc-919-05)', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      await expect(h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID)).resolves.toMatchObject({ kekVersion: 2 });

      expect(h.handovers.complete).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ organizationId: ORG_ID }), expect.objectContaining({ kekVersion: 2 }), undefined);
      expect(h.keks.record).toHaveBeenCalledWith(expect.anything(), ORG_ID, 2);
      expect(h.vaultClient.transitConfigKey).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ minDecryptionVersion: expect.anything() as unknown }));
    });

    // -----------------------------------------------------------------------
    // 9. Pending canary promoted on completion
    // -----------------------------------------------------------------------
    it('promotes pending canary on completion: final update sets canaryCiphertext, nulls pending fields, sets kekVersion=2', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
      h.repos.secretRefRead.find.mockResolvedValue([]);

      await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

      const updateCalls = (h.repos.orgVaultWrite.update as jest.Mock).mock.calls as Array<[Record<string, unknown>, Record<string, unknown>]>;
      // Final finalize update should promote the canary and clear pending fields
      const finalUpdate = updateCalls.find(([, data]) => data.kekVersion === 2 && typeof data.pendingKekVersion === 'function');
      expect(finalUpdate).toBeDefined();
      expect(finalUpdate![1].canaryCiphertext).toBe(updateCalls.find(([, data]) => data.pendingKekVersion === 2)![1].pendingCanaryCiphertext);
      expect(finalUpdate![1].pendingCanaryCiphertext).toEqual(expect.any(Function));
      expect(finalUpdate![1].pendingKekVersion).toEqual(expect.any(Function));
      expect(finalUpdate![1].rotatedAt).toBeInstanceOf(Date);
    });

    // -----------------------------------------------------------------------
    // 10. Audit log: KEK_ROTATE, succeeded=true
    // -----------------------------------------------------------------------
    it('appends KEK_ROTATE audit log entry with succeeded=true', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
      h.repos.secretRefRead.find.mockResolvedValue([]);

      await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

      h.expectAuditLog({
        action: SecretAccessActionENUM.KEK_ROTATE,
        organizationId: ORG_ID,
        succeeded: true,
      });
    });

    // -----------------------------------------------------------------------
    // 11a. Platform-generated newToken (dto.newToken omitted)
    // -----------------------------------------------------------------------
    it('omitted newToken: response includes generatedToken (44-char base58) and kekVersion=2', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
      h.repos.secretRefRead.find.mockResolvedValue([]);

      const result = await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN }, USER_ID);

      expect(result.kekVersion).toBe(2);
      expect(typeof result.generatedToken).toBe('string');
      expect(result.generatedToken!.length).toBeGreaterThanOrEqual(40);
    });

    // -----------------------------------------------------------------------
    // 11b. User-supplied newToken: no generatedToken in response
    // -----------------------------------------------------------------------
    it('user-supplied newToken: response omits generatedToken', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
      h.repos.secretRefRead.find.mockResolvedValue([]);

      const result = await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

      expect(result.kekVersion).toBe(2);
      expect(result.generatedToken).toBeUndefined();
    });

    // -----------------------------------------------------------------------
    // 12. Vault is LOCKED → should throw (not ACTIVE)
    // -----------------------------------------------------------------------
    it('throws when vault is LOCKED (not ACTIVE)', async () => {
      h.seedLockedOrg(ORG_ID);

      await expect(h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID)).rejects.toBeDefined();

      expect(h.vaultClient.transitRotateKey).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // 13. Org-scoping: reads OrganizationVault filtered by organizationId
    // -----------------------------------------------------------------------
    it('org-scoping: passes organizationId in the where clause to the vault-row gate (writer, SVC-BUG-009)', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
      h.repos.secretRefRead.find.mockResolvedValue([]);

      await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

      // SVC-BUG-009: rotate is a mutation path — its vault-row gate now reads the WRITER
      // (read-your-write), so assert org-scoping against orgVaultWrite, not the replica.
      const findOneCalls = (h.repos.orgVaultWrite.findOne as jest.Mock).mock.calls as Array<[Record<string, unknown>]>;
      expect(findOneCalls.length).toBeGreaterThan(0);
      expect(findOneCalls[0][0]).toMatchObject({ where: { organizationId: ORG_ID } });
    });
  });

  // -------------------------------------------------------------------------
  // P0.2 — brute-force lockout on EVERY canary-verify oracle, not just
  // verify-token. rotate / rotatePreview / rotateCommit / resumeRotation /
  // addRecoveryShares each derive K from a user-supplied token and verify it
  // against the stored canary — i.e. each is a token-guessing oracle. They must
  // all consult the SAME per-org consecutive-failure lockout that verify-token
  // does, and the lockout check must run BEFORE any key derivation (a locked org
  // never attempts a decrypt).
  // -------------------------------------------------------------------------

  describe('canary-verify brute-force lockout (P0.2)', () => {
    const ORG_ID = 'org-p02-lockout-1';
    const USER_ID = 'user-p02-lockout-1';
    const CORRECT_TOKEN = 'aB3dEfGhJkMnPqRsTuVwXyZ1234567890aB3dEfGhJk';
    const WRONG_TOKEN = 'qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq1111';
    // A second high-entropy token used where a SUPPLIED newToken must pass the
    // entropy gate (rotate asserts entropy on a caller-supplied newToken).
    const VALID_NEW_TOKEN = 'zZ9yY8xX7wW6vV5uU4tT3sS2rR1qQ0pP9oO8nN7mM6lL';

    function buildRealVault(orgId: string, token: string) {
      const kDerived: Buffer = deriveKDerived(token, orgId);
      const canaryExpected = 'kf-canary-v1';
      const canaryCiphertext: string = buildCanary(kDerived, canaryExpected);
      return { kDerived, canaryExpected, canaryCiphertext };
    }

    beforeEach(() => {
      h.repos.secretAccessLogWrite.save.mockResolvedValue({} as unknown as SecretAccessLog);
      h.repos.orgVaultWrite.update.mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] });
      h.repos.secretRefWrite.update.mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] });
      h.repos.secretRefRead.find.mockResolvedValue([]);
      h.repos.recoveryShareRead.find.mockResolvedValue([]);
      h.repos.recoveryShareWrite.find.mockResolvedValue([]);
    });

    // (a) rotate — once the org is locked out, a rotate with the CORRECT token is
    // still refused with the lockout 429, and NO key derivation / decrypt path is
    // entered (transitRotateKey is never called, Transit is never touched).
    it('rotate: after MAX_FAILURES wrong-token rotates, a CORRECT-token rotate is refused (429) with NO canary decrypt', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVault(ORG_ID, CORRECT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      // Burn MAX_FAILURES wrong-token rotate attempts — each rejects with 422
      // (TOKEN_INVALID) and records a failure toward the per-org lockout.
      for (let i = 0; i < VAULT_VERIFY_MAX_FAILURES; i++) {
        await expect(h.service.rotate(ORG_ID, { currentToken: WRONG_TOKEN, newToken: CORRECT_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 422 });
      }

      // Org is now locked out. A rotate with the CORRECT token must be refused
      // with the lockout 429 — and the lockout must short-circuit BEFORE any key
      // derivation, so Transit is never rotated.
      h.vaultClient.transitRotateKey.mockClear();
      await expect(h.service.rotate(ORG_ID, { currentToken: CORRECT_TOKEN, newToken: WRONG_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 429 });
      expect(h.vaultClient.transitRotateKey).not.toHaveBeenCalled();
    });

    // (b) rotatePreview — same contract.
    it('rotatePreview: after MAX_FAILURES wrong-token previews, a CORRECT-token preview is refused (429) with Transit NOT rotated', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVault(ORG_ID, CORRECT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      for (let i = 0; i < VAULT_VERIFY_MAX_FAILURES; i++) {
        await expect(h.service.rotatePreview(ORG_ID, { currentToken: WRONG_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 422 });
      }

      h.vaultClient.transitRotateKey.mockClear();
      await expect(h.service.rotatePreview(ORG_ID, { currentToken: CORRECT_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 429 });
      expect(h.vaultClient.transitRotateKey).not.toHaveBeenCalled();
    });

    // (b) addRecoveryShares — same contract. addRecoveryShares Shamir-splits
    // K_derived after the canary check, so the lockout short-circuit must prevent
    // the split from ever running (recoveryShareWrite is never touched).
    it('addRecoveryShares: after MAX_FAILURES wrong-token calls, a CORRECT-token call is refused (429) with NO share split', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVault(ORG_ID, CORRECT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      // Wrong token → ForbiddenException('TOKEN_INVALID') = 403 today.
      for (let i = 0; i < VAULT_VERIFY_MAX_FAILURES; i++) {
        await expect(h.service.addRecoveryShares(ORG_ID, { orgToken: WRONG_TOKEN, threshold: 2, totalShares: 3 }, USER_ID)).rejects.toMatchObject({ status: 403 });
      }

      // Locked out — the CORRECT token is now refused with the lockout 429, and
      // the Shamir split / metadata transaction never runs.
      h.dataSource.transaction.mockClear();
      await expect(h.service.addRecoveryShares(ORG_ID, { orgToken: CORRECT_TOKEN, threshold: 2, totalShares: 3 }, USER_ID)).rejects.toMatchObject({ status: 429 });
      expect(h.dataSource.transaction).not.toHaveBeenCalled();
    });

    // (d) rotateCommit — closes the V1-FU1 follow-up deferred from P0.2. commit
    // routes its currentToken canary check through the SAME verifyTokenOrThrow, so
    // once the org is locked out a CORRECT-token commit must be refused with the
    // 429 BEFORE any rewrap task is spawned (the lockout short-circuits ahead of
    // the kNew derivation and the async runRotationTask). We drive the lockout via
    // rotateCommit's own wrong-currentToken failures (422 TOKEN_INVALID) to prove
    // commit both COUNTS toward and is GATED by the shared counter.
    it('rotateCommit: after MAX_FAILURES wrong-currentToken commits, a CORRECT-token commit is refused (429) with NO rewrap spawned', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVault(ORG_ID, CORRECT_TOKEN);
      const pending = buildRealVault(ORG_ID, VALID_NEW_TOKEN);
      // A vault mid-rotation: pendingKekVersion set, pendingCanary derived from the
      // (correct) new token so commit would otherwise proceed past the new-token gate.
      h.seedActiveOrg(ORG_ID, {
        canaryCiphertext,
        canaryExpected,
        kekVersion: 1,
        pendingKekVersion: 2,
        pendingCanaryCiphertext: pending.canaryCiphertext,
        transitKeyName: `org-kek-${ORG_ID}`,
      });

      // Burn MAX_FAILURES wrong-currentToken commits → 422 TOKEN_INVALID each.
      for (let i = 0; i < VAULT_VERIFY_MAX_FAILURES; i++) {
        await expect(h.service.rotateCommit(ORG_ID, { currentToken: WRONG_TOKEN, newToken: VALID_NEW_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 422 });
      }
      expect(h.unlockAttemptTracker.isLockedOut(ORG_ID)).toBe(true);

      // CORRECT currentToken now refused with the lockout 429; Transit + finalize
      // never run because the rewrap task is never spawned.
      h.vaultClient.transitConfigKey.mockClear();
      await expect(h.service.rotateCommit(ORG_ID, { currentToken: CORRECT_TOKEN, newToken: VALID_NEW_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 429 });
      // Flush microtasks: assert no async rewrap task ran.
      await new Promise((resolve) => setImmediate(resolve));
      expect(h.vaultClient.transitConfigKey).not.toHaveBeenCalled();
    });

    // (e) resumeRotation — closes the V1-FU1 follow-up deferred from P0.2.
    // resume verifies the currentToken canary through the SAME verifyTokenOrThrow,
    // so a locked-out org cannot resume even with the correct token, and the rewrap
    // (transitRotateKey/rewrap) is never entered.
    it('resumeRotation: after MAX_FAILURES wrong-currentToken resumes, a CORRECT-token resume is refused (429) with rewrap NOT entered', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVault(ORG_ID, CORRECT_TOKEN);
      const pending = buildRealVault(ORG_ID, VALID_NEW_TOKEN);
      h.seedActiveOrg(ORG_ID, {
        canaryCiphertext,
        canaryExpected,
        kekVersion: 1,
        pendingKekVersion: 2,
        pendingCanaryCiphertext: pending.canaryCiphertext,
        transitKeyName: `org-kek-${ORG_ID}`,
      });

      // resume throws a BARE 422 on a canary mismatch (historical no-message form).
      for (let i = 0; i < VAULT_VERIFY_MAX_FAILURES; i++) {
        await expect(h.service.resumeRotation(ORG_ID, { currentToken: WRONG_TOKEN, newToken: VALID_NEW_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 422 });
      }
      expect(h.unlockAttemptTracker.isLockedOut(ORG_ID)).toBe(true);

      h.vaultClient.transitConfigKey.mockClear();
      await expect(h.service.resumeRotation(ORG_ID, { currentToken: CORRECT_TOKEN, newToken: VALID_NEW_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 429 });
      expect(h.vaultClient.transitConfigKey).not.toHaveBeenCalled();
    });

    // (f) recover is INTENTIONALLY NOT lockout-gated — and MUST NOT be.
    //
    // recover() reconstructs K_derived from Shamir M-of-N shares (combine), NOT
    // from a guessable T_org token. The shares are high-entropy secrets handed to
    // the org once and never stored server-side; there is no online dictionary an
    // attacker can grind, so recover is not a brute-force oracle. Gating it on the
    // per-org consecutive-failure counter would instead create a DENIAL-OF-SERVICE:
    // an attacker who spams verify-token failures could lock the org out of its own
    // last-resort recovery path. This test documents + guards that decision:
    // recover does NOT consult the lockout and is NOT refused even when the org is
    // currently locked out from token-oracle failures. DO NOT add a lockout here.
    it('recover: is NOT lockout-gated — succeeds even while the org is locked out (Shamir shares are not a guessable oracle)', async () => {
      const { canaryCiphertext, canaryExpected, kDerived } = buildRealVault(ORG_ID, CORRECT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1, transitKeyName: `org-kek-${ORG_ID}` });

      // Force the org into a hard lockout via verify-token failures.
      for (let i = 0; i < VAULT_VERIFY_MAX_FAILURES; i++) {
        await h.service.verifyToken(ORG_ID, { orgToken: WRONG_TOKEN }, USER_ID);
      }
      expect(h.unlockAttemptTracker.isLockedOut(ORG_ID)).toBe(true);

      // Produce a real 2-of-3 share set for the SAME K_derived the canary expects.
      const raw: Uint8Array[] = await shamirSplit(new Uint8Array(kDerived.buffer, kDerived.byteOffset, kDerived.byteLength), 3, 2);
      const shareStrings = raw.map((s) => Buffer.from(s).toString('base64'));
      h.repos.recoveryShareWrite.find.mockResolvedValue([]);

      // recover must NOT throw the lockout 429 — it proceeds to rotate to a new token.
      const result = await h.service.recover(ORG_ID, { shares: shareStrings.slice(0, 2), newToken: VALID_NEW_TOKEN }, USER_ID);
      expect(result.kekVersion).toBe(2);
      // And it never consulted the lockout as a gate (Transit WAS rotated).
      expect(h.vaultClient.transitRotateKey).toHaveBeenCalled();
    });

    // svc-21-F1: recover's failure paths (SSS_COMBINE_FAILED + CANARY_MISMATCH)
    // count toward the shared lockout counter so bad-share brute-force attempts
    // accelerate lockout on the token-verify oracles. recover itself is never
    // gated (no isLockedOut check) so the escape hatch remains open. The
    // @Throttle(VERIFY_TOKEN_THROTTLE) on the route provides per-IP rate limiting.
    it('svc-21-F1: CANARY_MISMATCH from recover increments the shared lockout counter', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVault(ORG_ID, CORRECT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1, transitKeyName: `org-kek-${ORG_ID}` });

      // Build shares that combine but produce the WRONG K_derived (shares from a different token).
      const { kDerived: wrongKey } = buildRealVault(ORG_ID, WRONG_TOKEN);
      const wrongRaw: Uint8Array[] = await shamirSplit(new Uint8Array(wrongKey.buffer, wrongKey.byteOffset, wrongKey.byteLength), 2, 2);
      const wrongShareStrings = wrongRaw.map((s) => Buffer.from(s).toString('base64'));
      h.repos.recoveryShareWrite.find.mockResolvedValue([]);

      const beforeFailures = h.unlockAttemptTracker.isLockedOut(ORG_ID);
      expect(beforeFailures).toBe(false);

      // Submit bad shares — combine succeeds but canary mismatch is a failure.
      await expect(h.service.recover(ORG_ID, { shares: wrongShareStrings, newToken: VALID_NEW_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 422 });

      // The failure must have been counted toward the shared lockout counter.
      const spy = jest.spyOn(h.unlockAttemptTracker, 'recordFailure');
      // Verify count increased — drive to lockout boundary via more failures.
      // After MAX_FAILURES total failures, verify-token should be locked.
      for (let i = 1; i < VAULT_VERIFY_MAX_FAILURES; i++) {
        await h.service.verifyToken(ORG_ID, { orgToken: WRONG_TOKEN }, USER_ID);
      }
      // One bad recover already counted; one more verify-token failure should lock.
      expect(h.unlockAttemptTracker.isLockedOut(ORG_ID)).toBe(true);
      spy.mockRestore();
    });

    it('svc-21-F1: successful recover resets the shared lockout counter', async () => {
      const { canaryCiphertext, canaryExpected, kDerived } = buildRealVault(ORG_ID, CORRECT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1, transitKeyName: `org-kek-${ORG_ID}` });

      // Accrue just under the lockout threshold via verify-token failures.
      for (let i = 0; i < VAULT_VERIFY_MAX_FAILURES - 1; i++) {
        await h.service.verifyToken(ORG_ID, { orgToken: WRONG_TOKEN }, USER_ID);
      }
      expect(h.unlockAttemptTracker.isLockedOut(ORG_ID)).toBe(false);

      // Perform a successful recovery — should reset the counter.
      const raw: Uint8Array[] = await shamirSplit(new Uint8Array(kDerived.buffer, kDerived.byteOffset, kDerived.byteLength), 2, 2);
      const goodShares = raw.map((s) => Buffer.from(s).toString('base64'));
      h.repos.recoveryShareWrite.find.mockResolvedValue([]);
      await h.service.recover(ORG_ID, { shares: goodShares, newToken: VALID_NEW_TOKEN }, USER_ID);

      // Counter reset: one more verify-token failure should NOT immediately lock.
      await h.service.verifyToken(ORG_ID, { orgToken: WRONG_TOKEN }, USER_ID);
      // After counter reset + one new failure the org should NOT be locked out yet
      // (would need MAX_FAILURES consecutive failures from the reset).
      expect(h.unlockAttemptTracker.isLockedOut(ORG_ID)).toBe(false);
    });

    // (c) The lockout counter is SHARED across oracles: failures on one oracle
    // (rotatePreview) count toward the SAME per-org lockout that verify-token
    // consults. After MAX_FAILURES failed previews, verify-token itself is locked.
    it('shared counter: failed rotatePreview attempts lock out verify-token (and vice-versa)', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVault(ORG_ID, CORRECT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      // Drive the lockout entirely through rotatePreview failures.
      for (let i = 0; i < VAULT_VERIFY_MAX_FAILURES; i++) {
        await expect(h.service.rotatePreview(ORG_ID, { currentToken: WRONG_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 422 });
      }
      expect(h.unlockAttemptTracker.isLockedOut(ORG_ID)).toBe(true);

      // verify-token now short-circuits on the SAME lockout — returns the 429,
      // not { valid: true }, even with the correct token. (verify-token surfaces
      // the lockout as a thrown 429, distinct from its normal { valid:false }.)
      await expect(h.service.verifyToken(ORG_ID, { orgToken: CORRECT_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 429 });
      expect(h.kDerivedCache.getForKekVersion(ORG_ID, 1)).toBeUndefined();
    });

    // Reverse direction of (c): a successful canary-verify oracle resets the
    // shared counter, so a near-miss on rotatePreview followed by a successful
    // rotate does NOT leave the org locked.
    it('shared counter: a successful rotate resets the shared lockout counter', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVault(ORG_ID, CORRECT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      // One short of the threshold via rotatePreview.
      for (let i = 0; i < VAULT_VERIFY_MAX_FAILURES - 1; i++) {
        await expect(h.service.rotatePreview(ORG_ID, { currentToken: WRONG_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 422 });
      }

      // A successful rotate (correct currentToken) resets the shared counter.
      await h.service.rotate(ORG_ID, { currentToken: CORRECT_TOKEN, newToken: VALID_NEW_TOKEN }, USER_ID);
      expect(h.unlockAttemptTracker.isLockedOut(ORG_ID)).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // Phase 6.4 — resumeRotation
  // -------------------------------------------------------------------------

  describe('resumeRotation', () => {
    const ORG_ID = 'org-resume-test-1';
    const USER_ID = 'user-resume-123';
    // 44-char base58 tokens with sufficient entropy
    const CURRENT_TOKEN = 'aB3dEfGhJkMnPqRsTuVwXyZ1234567890aB3dEfGhJk';
    const NEW_TOKEN = 'zZ9yY8xX7wW6vV5uU4tT3sS2rR1qQ0pP9oO8nN7mM6lL';

    function buildPendingVault(orgId: string, currentToken: string, newToken: string) {
      const kOld: Buffer = deriveKDerived(currentToken, orgId);
      const kNew: Buffer = deriveKDerived(newToken, orgId);
      const canaryExpected = 'kf-canary-v1';
      const canaryCiphertext: string = buildCanary(kOld, canaryExpected);
      const pendingCanaryCiphertext: string = buildCanary(kNew, canaryExpected);
      return { kOld, kNew, canaryExpected, canaryCiphertext, pendingCanaryCiphertext };
    }

    beforeEach(() => {
      h.repos.secretAccessLogWrite.save.mockResolvedValue({} as unknown as SecretAccessLog);
      h.repos.orgVaultWrite.update.mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] });
      h.repos.secretRefWrite.update.mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] });
      h.repos.secretRefRead.find.mockResolvedValue([]);
    });

    // -----------------------------------------------------------------------
    // 1. No rotation in flight → ConflictException NO_ROTATION_IN_PROGRESS
    // -----------------------------------------------------------------------
    it('no rotation in flight: pendingKekVersion null → ConflictException with NO_ROTATION_IN_PROGRESS', async () => {
      h.seedActiveOrg(ORG_ID, { pendingKekVersion: undefined });

      await expectRejectsHttp(h.service.resumeRotation(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID), 409, 'NO_ROTATION_IN_PROGRESS');
    });

    // -----------------------------------------------------------------------
    // 2. Rotation lock acquired + released in finally
    // -----------------------------------------------------------------------
    it('happy path: acquires pg_try_advisory_lock and releases pg_advisory_unlock in finally', async () => {
      const { canaryCiphertext, canaryExpected, pendingCanaryCiphertext } = buildPendingVault(ORG_ID, CURRENT_TOKEN, NEW_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1, pendingKekVersion: 2, pendingCanaryCiphertext });

      await h.service.resumeRotation(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

      const queryCalls = (h.dataSource.query as jest.Mock).mock.calls as Array<[string]>;
      const lockCall = queryCalls.find(([sql]) => sql.includes('pg_try_advisory_lock'));
      const unlockCall = queryCalls.find(([sql]) => sql.includes('pg_advisory_unlock'));
      expect(lockCall).toBeDefined();
      expect(unlockCall).toBeDefined();
    });

    // -----------------------------------------------------------------------
    // 3. Concurrent resume rejected → ConflictException ROTATION_IN_PROGRESS
    // -----------------------------------------------------------------------
    it('concurrent resume rejected: lock returns false → ConflictException with ROTATION_IN_PROGRESS', async () => {
      const { canaryCiphertext, canaryExpected, pendingCanaryCiphertext } = buildPendingVault(ORG_ID, CURRENT_TOKEN, NEW_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1, pendingKekVersion: 2, pendingCanaryCiphertext });

      h.dataSource.query.mockImplementation((sql: string) => {
        if (sql.includes('pg_try_advisory_lock')) return Promise.resolve([{ acquired: false }]);
        if (sql.includes('pg_advisory_unlock')) return Promise.resolve([{}]);
        return Promise.resolve([]);
      });

      await expectRejectsHttp(h.service.resumeRotation(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID), 409, 'ROTATION_IN_PROGRESS');
    });

    // -----------------------------------------------------------------------
    // 4. currentToken canary mismatch → 422 (indistinguishable)
    // -----------------------------------------------------------------------
    it('currentToken canary mismatch → throws 422; lock released', async () => {
      const { canaryCiphertext, canaryExpected, pendingCanaryCiphertext } = buildPendingVault(ORG_ID, CURRENT_TOKEN, NEW_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1, pendingKekVersion: 2, pendingCanaryCiphertext });

      const WRONG_TOKEN = 'qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq1111';

      await expect(h.service.resumeRotation(ORG_ID, { currentToken: WRONG_TOKEN, newToken: NEW_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 422 });

      // Lock must have been released in finally
      const queryCalls = (h.dataSource.query as jest.Mock).mock.calls as Array<[string]>;
      const unlockCall = queryCalls.find(([sql]) => sql.includes('pg_advisory_unlock'));
      expect(unlockCall).toBeDefined();
    });

    // -----------------------------------------------------------------------
    // 5. newToken does NOT match pendingCanaryCiphertext → 422 with NEWTOKEN_MISMATCH
    // -----------------------------------------------------------------------
    it('newToken mismatch against pendingCanaryCiphertext → 422 with NEWTOKEN_MISMATCH in message', async () => {
      const { canaryCiphertext, canaryExpected, pendingCanaryCiphertext } = buildPendingVault(ORG_ID, CURRENT_TOKEN, NEW_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1, pendingKekVersion: 2, pendingCanaryCiphertext });

      const WRONG_NEW_TOKEN = 'pP8oO7nN6mM5lL4kK3jJ2iI1hH0gG9fF8eE7dD6cC5bB';

      await expectRejectsHttp(h.service.resumeRotation(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: WRONG_NEW_TOKEN }, USER_ID), 422, 'NEWTOKEN_MISMATCH');
    });

    // -----------------------------------------------------------------------
    // 6. One token
    // -----------------------------------------------------------------------
    it('one of the two tokens is enough when the change recorded the other', async () => {
      const { canaryCiphertext, canaryExpected, pendingCanaryCiphertext, kOld } = buildPendingVault(ORG_ID, CURRENT_TOKEN, NEW_TOKEN);
      const seed = () => h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1, pendingKekVersion: 2, pendingCanaryCiphertext });
      h.handovers.find.mockResolvedValue({ toKekVersion: 2, fromCanaryCiphertext: canaryCiphertext, sealedToken: 't', sealedFromKey: 'k', completedAt: null, returnTo: 'token' });
      h.handovers.openToken.mockResolvedValue(NEW_TOKEN);
      h.handovers.openFromKey.mockResolvedValue(Buffer.from(kOld));

      seed();
      await expect(h.service.resumeRotation(ORG_ID, { currentToken: CURRENT_TOKEN }, USER_ID)).resolves.toMatchObject({ kekVersion: 2, generatedToken: NEW_TOKEN });
      seed();
      const withNew = await h.service.resumeRotation(ORG_ID, { newToken: NEW_TOKEN }, USER_ID);
      expect(withNew).toMatchObject({ kekVersion: 2 });
      expect(withNew.generatedToken).toBeUndefined();
    });

    it('says which token is missing when the change did not record it, and refuses a request without any', async () => {
      const { canaryCiphertext, canaryExpected, pendingCanaryCiphertext } = buildPendingVault(ORG_ID, CURRENT_TOKEN, NEW_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1, pendingKekVersion: 2, pendingCanaryCiphertext });

      await expect(h.service.resumeRotation(ORG_ID, {}, USER_ID)).rejects.toMatchObject({ status: 400 });
      await expect(h.service.resumeRotation(ORG_ID, { currentToken: CURRENT_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 409, response: { code: 'ROTATION_NEEDS_NEW_TOKEN' } });
      await expect(h.service.resumeRotation(ORG_ID, { newToken: NEW_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 409, response: { code: 'ROTATION_NEEDS_CURRENT_TOKEN' } });
    });

    // -----------------------------------------------------------------------
    // 7. Rewrap loop resumes from partial state: only stragglers (kekVersion < pendingKekVersion) are rewrapped
    // -----------------------------------------------------------------------
    it('rewrap loop: rewraps only 3 stragglers already at old kekVersion; 2 already-new refs NOT touched', async () => {
      const { canaryCiphertext, canaryExpected, pendingCanaryCiphertext, kOld } = buildPendingVault(ORG_ID, CURRENT_TOKEN, NEW_TOKEN);
      h.seedActiveOrg(ORG_ID, {
        canaryCiphertext,
        canaryExpected,
        kekVersion: 1,
        pendingKekVersion: 2,
        pendingCanaryCiphertext,
        transitKeyName: `org-kek-${ORG_ID}`,
      });

      const fakeDek = Buffer.alloc(32, 0x42);
      const innerBlob = packAesGcm(aesGcmEncrypt(fakeDek, kOld));

      // 3 stragglers at old kekVersion (1)
      h.seedSecretRef(ORG_ID, { secretRefId: 'ref-straggler-1', migrationState: SecretRefMigrationStateENUM.PHASE2, kekVersion: 1, wrappedDek: 'vault:v1:STRAGGLER_1' });
      h.seedSecretRef(ORG_ID, { secretRefId: 'ref-straggler-2', migrationState: SecretRefMigrationStateENUM.PHASE2, kekVersion: 1, wrappedDek: 'vault:v1:STRAGGLER_2' });
      h.seedSecretRef(ORG_ID, { secretRefId: 'ref-straggler-3', migrationState: SecretRefMigrationStateENUM.PHASE2, kekVersion: 1, wrappedDek: 'vault:v1:STRAGGLER_3' });

      // 2 refs already at the new kekVersion (2)
      h.seedSecretRef(ORG_ID, { secretRefId: 'ref-done-1', kekVersion: 2 });
      h.seedSecretRef(ORG_ID, { secretRefId: 'ref-done-2', kekVersion: 2 });

      h.vaultClient.transitDecrypt.mockImplementation(() => Promise.resolve(Buffer.from(innerBlob, 'utf8')));
      h.vaultClient.transitEncrypt.mockResolvedValue('vault:v2:REWRAPPED');

      await h.service.resumeRotation(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

      const updateCalls = (h.repos.secretRefWrite.update as jest.Mock).mock.calls as Array<[Record<string, unknown>, Record<string, unknown>]>;
      // Exactly 3 updates — only the stragglers
      expect(updateCalls.length).toBe(3);
      const updatedIds = updateCalls.map(([where]) => where.secretRefId);
      expect(updatedIds).toContain('ref-straggler-1');
      expect(updatedIds).toContain('ref-straggler-2');
      expect(updatedIds).toContain('ref-straggler-3');
      // Verify find was called with kekVersion < pendingKekVersion (on the writer)
      const findCalls = (h.repos.secretRefWrite.find as jest.Mock).mock.calls as Array<[{ where?: { organizationId?: string } }]>;
      expect(findCalls.length).toBeGreaterThan(0);
      const findWhere = findCalls[0][0]?.where;
      expect(findWhere?.organizationId).toBe(ORG_ID);
    });

    // -----------------------------------------------------------------------
    // 8. Finalization runs: transitConfigKey, OrganizationVault promoted, dropPrevious, KEK_ROTATE audit log
    // -----------------------------------------------------------------------
    it('finalization: promotes canaryCiphertext, clears pending fields, completes the handover, retires the old versions, KEK_ROTATE audit log', async () => {
      const { canaryCiphertext, canaryExpected, pendingCanaryCiphertext } = buildPendingVault(ORG_ID, CURRENT_TOKEN, NEW_TOKEN);
      h.seedActiveOrg(ORG_ID, {
        canaryCiphertext,
        canaryExpected,
        kekVersion: 1,
        pendingKekVersion: 2,
        pendingCanaryCiphertext,
        transitKeyName: `org-kek-${ORG_ID}`,
      });

      await h.service.resumeRotation(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

      expect(h.handovers.complete).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ kekVersion: 2 }), undefined);
      expect(h.keks.record).toHaveBeenCalledWith(expect.anything(), ORG_ID, 2);

      // OrganizationVault finalize update
      const updateCalls = (h.repos.orgVaultWrite.update as jest.Mock).mock.calls as Array<[Record<string, unknown>, Record<string, unknown>]>;
      const finalUpdate = updateCalls.find(([, data]) => data.kekVersion === 2 && typeof data.pendingKekVersion === 'function');
      expect(finalUpdate).toBeDefined();
      expect(finalUpdate![1].canaryCiphertext).toBe(pendingCanaryCiphertext);
      expect(finalUpdate![1].pendingCanaryCiphertext).toEqual(expect.any(Function));
      expect(finalUpdate![1].rotatedAt).toBeInstanceOf(Date);

      // KEK_ROTATE audit log
      h.expectAuditLog({
        action: SecretAccessActionENUM.KEK_ROTATE,
        organizationId: ORG_ID,
        succeeded: true,
      });
    });

    // -----------------------------------------------------------------------
    // 9. Idempotent: all refs already at pendingKekVersion → rewrap loop no-op, finalization still runs
    // -----------------------------------------------------------------------
    it('idempotent: when all refs already at pendingKekVersion, rewrap loop is no-op and finalization still runs', async () => {
      const { canaryCiphertext, canaryExpected, pendingCanaryCiphertext } = buildPendingVault(ORG_ID, CURRENT_TOKEN, NEW_TOKEN);
      h.seedActiveOrg(ORG_ID, {
        canaryCiphertext,
        canaryExpected,
        kekVersion: 1,
        pendingKekVersion: 2,
        pendingCanaryCiphertext,
        transitKeyName: `org-kek-${ORG_ID}`,
      });

      // No refs to rewrap (all already migrated)
      h.repos.secretRefRead.find.mockResolvedValue([]);

      await h.service.resumeRotation(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

      // No ref updates
      expect(h.repos.secretRefWrite.update).not.toHaveBeenCalled();

      // Finalization still ran
      expect(h.handovers.complete).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ kekVersion: 2 }), undefined);

      // KEK_ROTATE audit log still emitted
      h.expectAuditLog({
        action: SecretAccessActionENUM.KEK_ROTATE,
        organizationId: ORG_ID,
        succeeded: true,
      });
    });
  });

  // -------------------------------------------------------------------------
  // Phase 6.4a — rotatePreview + rotateCommit (two-phase Rotate, bug #34 + #36)
  // -------------------------------------------------------------------------

  describe('rotatePreview / rotateCommit', () => {
    const ORG_ID = 'org-rotate-2phase-1';
    const USER_ID = 'user-rotate-2phase-1';
    const CURRENT_TOKEN = 'aB3dEfGhJkMnPqRsTuVwXyZ1234567890aB3dEfGhJk';
    const SUPPLIED_NEW_TOKEN = 'zZ9yY8xX7wW6vV5uU4tT3sS2rR1qQ0pP9oO8nN7mM6lL';

    function buildVaultWithCanary(orgId: string, currentToken: string) {
      const kOld: Buffer = deriveKDerived(currentToken, orgId);
      const canaryExpected = 'kf-canary-v1';
      const canaryCiphertext: string = buildCanary(kOld, canaryExpected);
      return { kOld, canaryExpected, canaryCiphertext };
    }

    function seedShareRows(orgId: string, totalShares: number, threshold: number, holderHints: (string | undefined)[]) {
      const rows = holderHints.map((hint, i) => ({
        shareId: `share-${i}`,
        organizationId: orgId,
        shareIndex: i,
        totalShares,
        threshold,
        holderHint: hint,
      })) as unknown as OrgVaultRecoveryShare[];
      h.repos.recoveryShareRead.find.mockResolvedValue(rows);
      h.repos.recoveryShareWrite.find.mockResolvedValue(rows);
      return rows;
    }

    beforeEach(() => {
      h.repos.secretAccessLogWrite.save.mockResolvedValue({} as unknown as SecretAccessLog);
      h.repos.orgVaultWrite.update.mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] });
      h.repos.secretRefWrite.update.mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] });
      h.repos.secretRefRead.find.mockResolvedValue([]);
      h.repos.recoveryShareRead.find.mockResolvedValue([]);
      h.repos.recoveryShareWrite.find.mockResolvedValue([]);
      // dataSource.transaction stub comes from the harness default; tests
      // override it only when they need to assert specific behavior.
    });

    // preview: persists pending state, NO rewrap, NO finalize, returns secrets.
    it('preview: persists pendingKekVersion + pendingCanaryCiphertext, does NOT rewrap or finalize, returns newToken + N shares', async () => {
      const { canaryCiphertext, canaryExpected } = buildVaultWithCanary(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
      seedShareRows(ORG_ID, 5, 3, ['alice', 'bob', 'carol', 'dave', 'eve']);

      const result = await h.service.rotatePreview(ORG_ID, { currentToken: CURRENT_TOKEN }, USER_ID);

      expect(result.pendingKekVersion).toBe(2);
      expect(typeof result.newToken).toBe('string');
      expect(result.newToken.length).toBeGreaterThanOrEqual(40);
      expect(result.generatedToken).toBe(true);
      expect(result.totalShares).toBe(5);
      expect(result.threshold).toBe(3);
      expect(result.holderHints).toEqual(['alice', 'bob', 'carol', 'dave', 'eve']);
      expect(result.newShares).toHaveLength(5);
      const updateCalls = (h.repos.orgVaultWrite.update as jest.Mock).mock.calls as Array<[Record<string, unknown>, Record<string, unknown>]>;
      const pendingUpdate = updateCalls.find(([, data]) => data.pendingKekVersion === 2);
      expect(pendingUpdate).toBeDefined();
      expect(pendingUpdate![1].pendingCanaryCiphertext).toBeDefined();
      expect(h.vaultClient.transitRotateKey).toHaveBeenCalledTimes(1);
      expect(h.vaultClient.transitConfigKey).not.toHaveBeenCalled();
      expect(h.repos.secretRefWrite.update).not.toHaveBeenCalled();
      expect(h.handovers.record).toHaveBeenCalledTimes(1);
      expect(h.handovers.complete).not.toHaveBeenCalled();
    });

    it('preview: user-supplied newToken is echoed back with generatedToken=false', async () => {
      const { canaryCiphertext, canaryExpected } = buildVaultWithCanary(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      const result = await h.service.rotatePreview(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: SUPPLIED_NEW_TOKEN }, USER_ID);

      expect(result.newToken).toBe(SUPPLIED_NEW_TOKEN);
      expect(result.generatedToken).toBe(false);
    });

    it('preview: wrong currentToken → 422; Transit NOT rotated, no pending state written', async () => {
      const { canaryCiphertext, canaryExpected } = buildVaultWithCanary(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      const WRONG_TOKEN = 'qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq1111';
      await expect(h.service.rotatePreview(ORG_ID, { currentToken: WRONG_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 422 });

      expect(h.vaultClient.transitRotateKey).not.toHaveBeenCalled();
      expect(h.repos.orgVaultWrite.update).not.toHaveBeenCalled();
    });

    it('preview: org with no recovery_shares rows returns empty newShares and a token-only warning', async () => {
      const { canaryCiphertext, canaryExpected } = buildVaultWithCanary(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      const result = await h.service.rotatePreview(ORG_ID, { currentToken: CURRENT_TOKEN }, USER_ID);

      expect(result.newShares).toEqual([]);
      expect(result.totalShares).toBe(0);
      expect(result.threshold).toBe(0);
      expect(result.warning).toMatch(/no recovery shares/i);
    });

    it('preview: vault LOCKED → ConflictException; Transit NOT rotated', async () => {
      h.seedLockedOrg(ORG_ID);
      await expect(h.service.rotatePreview(ORG_ID, { currentToken: CURRENT_TOKEN }, USER_ID)).rejects.toBeDefined();
      expect(h.vaultClient.transitRotateKey).not.toHaveBeenCalled();
    });

    it('commit: returns operationId immediately; background task finalizes and publishes rotation.completed', async () => {
      const kOld: Buffer = deriveKDerived(CURRENT_TOKEN, ORG_ID);
      const kNew: Buffer = deriveKDerived(SUPPLIED_NEW_TOKEN, ORG_ID);
      const canaryExpected = 'kf-canary-v1';
      const canaryCiphertext = buildCanary(kOld, canaryExpected);
      const pendingCanaryCiphertext = buildCanary(kNew, canaryExpected);
      h.seedActiveOrg(ORG_ID, {
        canaryCiphertext,
        canaryExpected,
        kekVersion: 1,
        pendingKekVersion: 2,
        pendingCanaryCiphertext,
        transitKeyName: `org-kek-${ORG_ID}`,
      });
      seedShareRows(ORG_ID, 5, 3, ['alice', 'bob', 'carol', 'dave', 'eve']);

      // rotateCommit returns 202 Accepted immediately
      const result = await h.service.rotateCommit(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: SUPPLIED_NEW_TOKEN }, USER_ID);

      expect(typeof result.operationId).toBe('string');
      expect(result.operationId.length).toBeGreaterThan(0);
      // No legacy kekVersion/rotatedAt on the accepted response
      expect(result).not.toHaveProperty('kekVersion');
      expect(result).not.toHaveProperty('rotatedAt');

      // Flush the microtask queue so runRotationTask completes
      await new Promise((resolve) => setImmediate(resolve));

      expect(h.handovers.complete).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ kekVersion: 2 }), undefined);
      expect(h.keks.record).toHaveBeenCalledWith(expect.anything(), ORG_ID, 2);

      // rotation.completed event published
      const completedCall = h.vaultEventBus.publish.mock.calls.find(([, event]) => event === 'rotation.completed');
      expect(completedCall).toBeDefined();
      if (!completedCall) throw new Error('completedCall not found');
      expect(completedCall[2]).toMatchObject({ operationId: result.operationId });
    });

    it('commit: no pendingKekVersion → ConflictException NO_ROTATION_IN_PROGRESS', async () => {
      h.seedActiveOrg(ORG_ID, { pendingKekVersion: undefined });
      await expectRejectsHttp(h.service.rotateCommit(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: SUPPLIED_NEW_TOKEN }, USER_ID), 409, 'NO_ROTATION_IN_PROGRESS');
    });

    it('commit: newToken does not match pendingCanaryCiphertext → 422 NEWTOKEN_MISMATCH', async () => {
      const kOld: Buffer = deriveKDerived(CURRENT_TOKEN, ORG_ID);
      const kNewExpected: Buffer = deriveKDerived(SUPPLIED_NEW_TOKEN, ORG_ID);
      const canaryExpected = 'kf-canary-v1';
      const canaryCiphertext = buildCanary(kOld, canaryExpected);
      const pendingCanaryCiphertext = buildCanary(kNewExpected, canaryExpected);
      h.seedActiveOrg(ORG_ID, {
        canaryCiphertext,
        canaryExpected,
        kekVersion: 1,
        pendingKekVersion: 2,
        pendingCanaryCiphertext,
      });

      const WRONG_NEW_TOKEN = 'pP8oO7nN6mM5lL4kK3jJ2iI1hH0gG9fF8eE7dD6cC5bB';
      await expectRejectsHttp(h.service.rotateCommit(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: WRONG_NEW_TOKEN }, USER_ID), 422, 'NEWTOKEN_MISMATCH');

      expect(h.dataSource.transaction).not.toHaveBeenCalled();
    });

    it('commit: rewrap throws in background task → rotation.failed event published; finalize does NOT run, recovery_shares metadata stays intact', async () => {
      const kOld: Buffer = deriveKDerived(CURRENT_TOKEN, ORG_ID);
      const kNew: Buffer = deriveKDerived(SUPPLIED_NEW_TOKEN, ORG_ID);
      const canaryExpected = 'kf-canary-v1';
      const canaryCiphertext = buildCanary(kOld, canaryExpected);
      const pendingCanaryCiphertext = buildCanary(kNew, canaryExpected);
      h.seedActiveOrg(ORG_ID, {
        canaryCiphertext,
        canaryExpected,
        kekVersion: 1,
        pendingKekVersion: 2,
        pendingCanaryCiphertext,
        transitKeyName: `org-kek-${ORG_ID}`,
      });
      h.seedSecretRef(ORG_ID, {
        secretRefId: 'ref-phase2-x',
        migrationState: SecretRefMigrationStateENUM.PHASE2,
        kekVersion: 1,
        wrappedDek: 'vault:v1:WRAPPED',
      });
      h.vaultClient.tokenCreate.mockResolvedValue({ clientToken: 'tok' });
      // Make transitDecrypt fail — this runs inside runRotationTask (background)
      h.vaultClient.transitDecrypt.mockRejectedValue(new Error('vault unreachable'));

      // rotateCommit itself resolves with operationId — it does NOT throw
      const result = await h.service.rotateCommit(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: SUPPLIED_NEW_TOKEN }, USER_ID);

      expect(typeof result.operationId).toBe('string');

      // Flush the background task so it runs and emits rotation.failed
      await new Promise((resolve) => setImmediate(resolve));

      // The end of the change must NOT have run
      expect(h.handovers.complete).not.toHaveBeenCalled();
      expect(h.keks.record).not.toHaveBeenCalled();

      // rotation.failed event must have been published
      const failedCall = h.vaultEventBus.publish.mock.calls.find(([, event]) => event === 'rotation.failed');
      expect(failedCall).toBeDefined();
      if (!failedCall) throw new Error('failedCall not found');
      expect(failedCall[2]).toMatchObject({ operationId: result.operationId, error: 'vault unreachable' });

      // V1: a background rewrap failure must ALSO persist a KEK_ROTATE failure
      // audit row (succeeded:false + the reason, NO key material) so the failure
      // is observable in the durable audit trail, not just the ephemeral SSE.
      const auditCalls = h.repos.secretAccessLogWrite.save.mock.calls as Array<[Record<string, unknown>]>;
      const failureAudit = auditCalls.find(([row]) => row.action === SecretAccessActionENUM.KEK_ROTATE && row.succeeded === false);
      expect(failureAudit).toBeDefined();
      if (!failureAudit) throw new Error('KEK_ROTATE failure audit row not found');
      expect(String(failureAudit[0].errorReason)).toContain('commit-failed');
      expect(String(failureAudit[0].errorReason)).toContain('vault unreachable');
      // PATTERN-NOLOG-SECRET: the reason must not leak token / share / key bytes.
      expect(String(failureAudit[0].errorReason)).not.toContain(SUPPLIED_NEW_TOKEN);
      expect(String(failureAudit[0].errorReason)).not.toContain(CURRENT_TOKEN);
    });

    it('preview emits KEK_ROTATE / succeeded=true / errorReason=preview', async () => {
      const { canaryCiphertext, canaryExpected } = buildVaultWithCanary(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      await h.service.rotatePreview(ORG_ID, { currentToken: CURRENT_TOKEN }, USER_ID);

      h.expectAuditLog({
        action: SecretAccessActionENUM.KEK_ROTATE,
        organizationId: ORG_ID,
        succeeded: true,
        errorReason: 'preview',
      });
    });
  });

  // -------------------------------------------------------------------------
  // Phase 6.5 — lock + getStatus
  // -------------------------------------------------------------------------

  describe('lock', () => {
    const ORG_ID = 'org-lock-test-1';
    const USER_ID = 'user-lock-123';

    beforeEach(() => {
      h.seedActiveOrg(ORG_ID);
      h.repos.secretAccessLogWrite.save.mockResolvedValue({} as unknown as SecretAccessLog);
    });

    it('locks the vault for every instance and returns { status: "LOCKED" }', async () => {
      const result = await h.service.lock(ORG_ID, USER_ID);

      expect(h.vaultLock.lock).toHaveBeenCalledWith(ORG_ID);
      expect(result).toEqual({ status: 'LOCKED' });
    });

    it('does not answer LOCKED when there is nothing to lock', async () => {
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null);
      await expect(h.service.lock(ORG_ID, USER_ID)).rejects.toMatchObject({ status: 404 });
      h.seedUninitializedOrg(ORG_ID);
      await expect(h.service.lock(ORG_ID, USER_ID)).rejects.toMatchObject({ status: 404 });
      h.seedActiveOrg(ORG_ID, { status: OrgVaultStatusENUM.STRANDED });
      await expect(h.service.lock(ORG_ID, USER_ID)).rejects.toMatchObject({ status: 409 });
      expect(h.vaultLock.lock).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // 3. Audit log: KEK_LOCK, succeeded=true
    // -----------------------------------------------------------------------
    it('appends KEK_LOCK audit log entry with succeeded=true', async () => {
      await h.service.lock(ORG_ID, USER_ID);

      h.expectAuditLog({
        action: SecretAccessActionENUM.KEK_LOCK,
        organizationId: ORG_ID,
        succeeded: true,
      });
    });

    // -----------------------------------------------------------------------
    // 4. Audit log actor fields
    // -----------------------------------------------------------------------
    it('audit log entry contains actorType=USER and actorId matching userId', async () => {
      await h.service.lock(ORG_ID, USER_ID);

      const calls = (h.repos.secretAccessLogWrite.save as jest.Mock).mock.calls as Array<[Record<string, unknown>]>;
      const lockLog = calls.find(([saved]) => saved.action === 'KEK_LOCK')?.[0];
      expect(lockLog).toBeDefined();
      if (!lockLog) throw new Error('lockLog not found');
      expect(lockLog.actorType).toBe('USER');
      expect(lockLog.actorId).toBe(USER_ID);
    });
  });

  // -------------------------------------------------------------------------
  // adminLock — PLATFORM_ADMIN lock. SVC-BUG-009 (mutation gate reads the WRITER)
  // + SVC-BUG-011 (a STRANDED vault must NOT be clobbered to LOCKED). This method
  // had no describe block before (finding SVC-TEST — the STRANDED clobber shipped
  // green precisely because it was untested).
  // -------------------------------------------------------------------------
  describe('adminLock', () => {
    const ORG_ID = 'org-adminlock-1';
    const ACTOR_ID = 'admin-actor-1';

    beforeEach(() => {
      h.repos.secretAccessLogWrite.save.mockResolvedValue({} as unknown as SecretAccessLog);
      h.repos.orgVaultWrite.update.mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] });
    });

    it('ACTIVE vault → locks for every instance, publishes vault.locked, audits, returns LOCKED', async () => {
      h.seedActiveOrg(ORG_ID, { status: OrgVaultStatusENUM.ACTIVE });

      const result = await h.service.adminLock(ORG_ID, ACTOR_ID);

      expect(result).toEqual({ status: 'LOCKED' });
      // SVC-BUG-009: the gating read came from the writer, not the replica.
      expect(h.repos.orgVaultWrite.findOne).toHaveBeenCalledWith({ where: { organizationId: ORG_ID } });
      expect(h.vaultLock.lock).toHaveBeenCalledWith(ORG_ID);
      expect(h.vaultEventBus.publish).toHaveBeenCalledWith(ORG_ID, 'vault.locked', expect.objectContaining({ actorType: 'PLATFORM_ADMIN', actorId: ACTOR_ID }));
      h.expectAuditLog({ action: SecretAccessActionENUM.KEK_LOCK, organizationId: ORG_ID, succeeded: true });
    });

    it('SVC-BUG-011 — STRANDED vault: throws VAULT_STRANDED and does NOT overwrite the status with LOCKED', async () => {
      h.seedActiveOrg(ORG_ID, { status: OrgVaultStatusENUM.STRANDED });

      let caught: unknown;
      await h.service.adminLock(ORG_ID, ACTOR_ID).catch((e: unknown) => {
        caught = e;
      });

      expect(caught).toMatchObject({ status: 409 });
      expect((caught as { getResponse?: () => unknown }).getResponse?.()).toMatchObject({ code: 'VAULT_STRANDED' });
      // The stranded signal is preserved — no status write, no cache drop, no event.
      expect(h.vaultLock.lock).not.toHaveBeenCalled();
      expect(h.vaultEventBus.publish).not.toHaveBeenCalled();
    });

    it('idempotent: already LOCKED → returns LOCKED without writing status / publishing', async () => {
      h.seedActiveOrg(ORG_ID, { status: OrgVaultStatusENUM.LOCKED });

      const result = await h.service.adminLock(ORG_ID, ACTOR_ID);

      expect(result).toEqual({ status: 'LOCKED' });
      expect(h.vaultLock.lock).not.toHaveBeenCalled();
      expect(h.vaultEventBus.publish).not.toHaveBeenCalled();
    });

    it('idempotent: UNINITIALIZED → returns LOCKED without writing status', async () => {
      h.seedActiveOrg(ORG_ID, { status: OrgVaultStatusENUM.UNINITIALIZED });

      const result = await h.service.adminLock(ORG_ID, ACTOR_ID);

      expect(result).toEqual({ status: 'LOCKED' });
      expect(h.vaultLock.lock).not.toHaveBeenCalled();
    });

    it('throws 404 when there is no vault row for the org', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(null);
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null);

      await expect(h.service.adminLock(ORG_ID, ACTOR_ID)).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('getStatus', () => {
    const ORG_ID = 'org-status-test-1';

    beforeEach(() => {
      // Default: no migration-pending refs.
      h.repos.secretRefRead.count.mockResolvedValue(0);
      // Default: no recovery shares configured.
      h.repos.recoveryShareRead.findOne.mockResolvedValue(null);
    });

    // -----------------------------------------------------------------------
    // 4. ACTIVE org, cache populated, no migration pending
    // -----------------------------------------------------------------------
    it('ACTIVE org with cache populated: returns { status: ACTIVE, kekVersion: 1, cacheState: "cached", migrationPending: false }', async () => {
      h.seedActiveOrg(ORG_ID, { kekVersion: 1 });
      // Populate cache so cacheState reports 'cached'.
      h.kDerivedCache.put(ORG_ID, 1, Buffer.alloc(32, 0x22));

      const result = await h.service.getStatus(ORG_ID);

      expect(result.status).toBe('ACTIVE');
      expect(result.kekVersion).toBe(1);
      expect(result.cacheState).toBe('cached');
      expect(result.migrationPending).toBe(false);
    });

    // -----------------------------------------------------------------------
    // 5. ACTIVE org, cache empty (post-restart)
    // -----------------------------------------------------------------------
    it('ACTIVE org with cache empty: returns cacheState "locked"', async () => {
      h.seedActiveOrg(ORG_ID, { kekVersion: 1 });
      // No cache entry.

      const result = await h.service.getStatus(ORG_ID);

      expect(result.cacheState).toBe('locked');
    });

    // -----------------------------------------------------------------------
    // 6. migrationPending=true when at least one SecretRef is not PHASE2
    // -----------------------------------------------------------------------
    it('migrationPending=true when at least one SecretRef has migrationState != PHASE2', async () => {
      h.seedActiveOrg(ORG_ID, { kekVersion: 1 });
      h.repos.secretRefRead.count.mockResolvedValue(2);

      const result = await h.service.getStatus(ORG_ID);

      expect(result.migrationPending).toBe(true);
    });

    // -----------------------------------------------------------------------
    // 7. migrationPending=false when all SecretRefs are PHASE2 or none exist
    // -----------------------------------------------------------------------
    it('migrationPending=false when count of non-PHASE2 refs is zero', async () => {
      h.seedActiveOrg(ORG_ID, { kekVersion: 1 });
      h.repos.secretRefRead.count.mockResolvedValue(0);

      const result = await h.service.getStatus(ORG_ID);

      expect(result.migrationPending).toBe(false);
    });

    // -----------------------------------------------------------------------
    // 8. UNINITIALIZED: no vault row returns safe defaults
    // -----------------------------------------------------------------------
    it('UNINITIALIZED: no vault row returns { status: UNINITIALIZED, kekVersion: null, cacheState: "locked", migrationPending: false }', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(null);

      const result = await h.service.getStatus(ORG_ID);

      expect(result.status).toBe('UNINITIALIZED');
      expect(result.kekVersion).toBeNull();
      expect(result.cacheState).toBe('locked');
      expect(result.migrationPending).toBe(false);
      expect(result.recoveryThreshold).toBeNull();
      expect(result.recoveryTotalShares).toBeNull();
    });

    // -----------------------------------------------------------------------
    // 9. Never returns key material
    // -----------------------------------------------------------------------
    it('never returns key material: result has no kDerived, wrappedDek, transitKeyName, or canaryCiphertext', async () => {
      h.seedActiveOrg(ORG_ID, { kekVersion: 1 });
      h.kDerivedCache.put(ORG_ID, 1, Buffer.alloc(32, 0x33));

      const result = await h.service.getStatus(ORG_ID);

      const keys = Object.keys(result);
      expect(keys).not.toContain('kDerived');
      expect(keys).not.toContain('wrappedDek');
      expect(keys).not.toContain('transitKeyName');
      expect(keys).not.toContain('canaryCiphertext');
    });

    // -----------------------------------------------------------------------
    // Org-scoping: findOne must include organizationId in where clause
    // -----------------------------------------------------------------------
    it('org-scoping: passes organizationId in where clause to orgVaultRead.findOne', async () => {
      h.seedActiveOrg(ORG_ID, { kekVersion: 1 });

      await h.service.getStatus(ORG_ID);

      const calls = (h.repos.orgVaultRead.findOne as jest.Mock).mock.calls as Array<[Record<string, unknown>]>;
      expect(calls.length).toBeGreaterThan(0);
      expect(calls[0][0]).toMatchObject({ where: { organizationId: ORG_ID } });
    });

    // -----------------------------------------------------------------------
    // 10. returns migrationPendingCount and pendingKekVersion
    // -----------------------------------------------------------------------
    it('returns migrationPendingCount and pendingKekVersion', async () => {
      // Arrange: an ACTIVE org with kekVersion=2, pendingKekVersion=3, and 7
      // Phase-1 SecretRefs (simulated via count mock returning 7).
      h.seedActiveOrg(ORG_ID, { kekVersion: 2, pendingKekVersion: 3 });
      h.repos.secretRefRead.count.mockResolvedValue(7);

      const result = await h.service.getStatus(ORG_ID);

      expect(result.kekVersion).toBe(2);
      expect(result.migrationPendingCount).toBe(7);
      expect(result.migrationPending).toBe(true);
      expect(result.pendingKekVersion).toBe(3);
    });

    // -----------------------------------------------------------------------
    // 11. ACTIVE org WITH recovery shares: surfaces threshold + totalShares
    // -----------------------------------------------------------------------
    it('ACTIVE org with recovery row: recoveryThreshold and recoveryTotalShares reflect the row values', async () => {
      h.seedActiveOrg(ORG_ID, { kekVersion: 1 });
      const shareRow: Partial<OrgVaultRecoveryShare> = {
        shareId: 'share-0',
        organizationId: ORG_ID,
        shareIndex: 0,
        threshold: 2,
        totalShares: 4,
      };
      h.repos.recoveryShareRead.findOne.mockResolvedValue(shareRow as OrgVaultRecoveryShare);

      const result = await h.service.getStatus(ORG_ID);

      expect(result.recoveryThreshold).toBe(2);
      expect(result.recoveryTotalShares).toBe(4);
    });

    // -----------------------------------------------------------------------
    // 12. ACTIVE org WITHOUT recovery shares: both fields are null
    // -----------------------------------------------------------------------
    it('ACTIVE org with no recovery row: recoveryThreshold and recoveryTotalShares are null', async () => {
      h.seedActiveOrg(ORG_ID, { kekVersion: 1 });
      h.repos.recoveryShareRead.findOne.mockResolvedValue(null);

      const result = await h.service.getStatus(ORG_ID);

      expect(result.recoveryThreshold).toBeNull();
      expect(result.recoveryTotalShares).toBeNull();
    });

    // -----------------------------------------------------------------------
    // 13. recoveryShareRead uses the read replica (not the write repo)
    // -----------------------------------------------------------------------
    it('reads recovery shares via the read replica (recoveryShareRead.findOne, not recoveryShareWrite)', async () => {
      h.seedActiveOrg(ORG_ID, { kekVersion: 1 });

      await h.service.getStatus(ORG_ID);

      expect(h.repos.recoveryShareRead.findOne).toHaveBeenCalledWith({ where: { organizationId: ORG_ID } });
      expect(h.repos.recoveryShareWrite.findOne).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Phase 6.6 — recover
  // -------------------------------------------------------------------------

  describe('recover', () => {
    const ORG_ID = 'org-recover-test-1';
    const USER_ID = 'user-recover-123';
    const NEW_TOKEN = 'zZ9yY8xX7wW6vV5uU4tT3sS2rR1qQ0pP9oO8nN7mM6lL';

    /**
     * Build a real K_derived, canary, and Shamir shares for the given orgId.
     * Returns everything needed to seed the vault and call recover().
     */
    async function buildRealVaultWithShares(orgId: string) {
      const kDerived: Buffer = deriveKDerived('does-not-matter-for-shares', orgId);
      const canaryExpected = 'kf-canary-v1';
      const canaryCiphertext: string = buildCanary(kDerived, canaryExpected);

      // Split K_derived into 5 shares with threshold 3.
      const rawShares: Uint8Array[] = await shamirSplit(new Uint8Array(kDerived.buffer, kDerived.byteOffset, kDerived.byteLength), 5, 3);
      const shareStrings: string[] = rawShares.map((s: Uint8Array) => Buffer.from(s).toString('base64'));

      return { kDerived, canaryExpected, canaryCiphertext, shareStrings };
    }

    beforeEach(() => {
      h.repos.secretAccessLogWrite.save.mockResolvedValue({} as unknown as SecretAccessLog);
      h.repos.orgVaultWrite.update.mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] });
      h.repos.secretRefRead.find.mockResolvedValue([]);
      h.repos.secretRefWrite.update.mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] });
    });

    // -----------------------------------------------------------------------
    // 1. Happy path: SSS reconstruct from valid shares → canary passes → rotate
    // -----------------------------------------------------------------------
    it('happy path: 3-of-5 shares reconstruct K_derived, canary verifies, rotate flow executes end-to-end', async () => {
      const { canaryCiphertext, canaryExpected, shareStrings } = await buildRealVaultWithShares(ORG_ID);
      h.seedActiveOrg(ORG_ID, {
        canaryCiphertext,
        canaryExpected,
        kekVersion: 1,
        transitKeyName: `org-kek-${ORG_ID}`,
      });

      const result = await h.service.recover(ORG_ID, { shares: shareStrings.slice(0, 3), newToken: NEW_TOKEN }, USER_ID);

      // Rotation pipeline executed
      expect(h.vaultClient.transitRotateKey).toHaveBeenCalledWith(`org-kek-${ORG_ID}`);
      expect(h.keks.record).toHaveBeenCalledWith(expect.anything(), ORG_ID, 2);

      // OrganizationVault updated (pending marker + finalize)
      const updateCalls = (h.repos.orgVaultWrite.update as jest.Mock).mock.calls as Array<[Record<string, unknown>, Record<string, unknown>]>;
      const pendingUpdate = updateCalls.find(([, data]) => data.pendingKekVersion === 2);
      expect(pendingUpdate).toBeDefined();
      const finalizeUpdate = updateCalls.find(([, data]) => data.kekVersion === 2);
      expect(finalizeUpdate).toBeDefined();

      // Return value
      expect(result.status).toBe('ACTIVE');
      expect(result.kekVersion).toBe(2);
      expect(result.generatedToken).toBeUndefined(); // explicit newToken supplied
      expect(result.warning).toMatch(/invalidated/);
    });

    // -----------------------------------------------------------------------
    // 2. Platform-generated newToken when dto.newToken omitted
    // -----------------------------------------------------------------------
    it('platform-generated newToken: returns generatedToken when dto.newToken omitted', async () => {
      const { canaryCiphertext, canaryExpected, shareStrings } = await buildRealVaultWithShares(ORG_ID);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      const result = await h.service.recover(ORG_ID, { shares: shareStrings.slice(0, 3) }, USER_ID);

      expect(typeof result.generatedToken).toBe('string');
      expect(result.generatedToken!.length).toBeGreaterThan(30);
    });

    // -----------------------------------------------------------------------
    // 3. Audit log: KEK_RECOVER (succeeded=true) THEN KEK_ROTATE (recovery-initiated)
    // -----------------------------------------------------------------------
    it('audit log: KEK_RECOVER success appended FIRST, then KEK_ROTATE with errorReason=recovery-initiated', async () => {
      const { canaryCiphertext, canaryExpected, shareStrings } = await buildRealVaultWithShares(ORG_ID);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      await h.service.recover(ORG_ID, { shares: shareStrings.slice(0, 3), newToken: NEW_TOKEN }, USER_ID);

      const saveCalls = (h.repos.secretAccessLogWrite.save as jest.Mock).mock.calls as Array<[Record<string, unknown>]>;
      const recoverLog = saveCalls.find(([s]) => s.action === 'KEK_RECOVER' && s.succeeded === true);
      const rotateLog = saveCalls.find(([s]) => s.action === 'KEK_ROTATE' && s.errorReason === 'recovery-initiated');

      expect(recoverLog).toBeDefined();
      expect(rotateLog).toBeDefined();

      // KEK_RECOVER must precede KEK_ROTATE in call order
      const recoverIdx = saveCalls.indexOf(recoverLog!);
      const rotateIdx = saveCalls.indexOf(rotateLog!);
      expect(recoverIdx).toBeLessThan(rotateIdx);
    });

    // -----------------------------------------------------------------------
    // 4. Mismatched shares (wrong org) → canary fails → 422 + audit KEK_RECOVER failed
    // -----------------------------------------------------------------------
    it('mismatched shares (wrong org): reconstructed K_derived fails canary → 422, audit log KEK_RECOVER succeeded=false', async () => {
      const { canaryCiphertext, canaryExpected } = await buildRealVaultWithShares(ORG_ID);
      // Shares built for a different org — reconstructed K_derived won't match this org's canary
      const { shareStrings: wrongOrgShares } = await buildRealVaultWithShares('org-other-111');
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      await expect(h.service.recover(ORG_ID, { shares: wrongOrgShares.slice(0, 3), newToken: NEW_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 422 });

      // No rotation should have started
      expect(h.vaultClient.transitRotateKey).not.toHaveBeenCalled();

      // Audit log: failed KEK_RECOVER
      h.expectAuditLog({ action: SecretAccessActionENUM.KEK_RECOVER, succeeded: false, errorReason: 'canary-mismatch' });
    });

    // -----------------------------------------------------------------------
    // 5. Insufficient shares → combine throws → 422 + audit KEK_RECOVER failed
    // -----------------------------------------------------------------------
    it('insufficient shares (1 of 3 required): combine throws or returns garbage → 422, audit KEK_RECOVER sss-combine-failed', async () => {
      const { canaryCiphertext, canaryExpected, shareStrings } = await buildRealVaultWithShares(ORG_ID);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      // Supply only 1 share when threshold is 3; combine will throw or produce garbage
      await expect(h.service.recover(ORG_ID, { shares: [shareStrings[0]], newToken: NEW_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 422 });

      expect(h.vaultClient.transitRotateKey).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // 6. No vault row → 404
    // -----------------------------------------------------------------------
    it('no vault row: throws NotFoundException (404)', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(null);

      await expect(h.service.recover(ORG_ID, { shares: ['dGVzdA==', 'dGVzdA==', 'dGVzdA=='], newToken: NEW_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 404 });
    });

    // -----------------------------------------------------------------------
    // 7. Concurrent recover → lock held → 409 ROTATION_IN_PROGRESS
    // -----------------------------------------------------------------------
    it('concurrent recover: lock already held → ConflictException ROTATION_IN_PROGRESS', async () => {
      const { canaryCiphertext, canaryExpected, shareStrings } = await buildRealVaultWithShares(ORG_ID);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      h.dataSource.query.mockImplementation((sql: string) => {
        if (sql.includes('pg_try_advisory_lock')) return Promise.resolve([{ acquired: false }]);
        if (sql.includes('pg_advisory_unlock')) return Promise.resolve([{}]);
        return Promise.resolve([]);
      });

      await expectRejectsHttp(h.service.recover(ORG_ID, { shares: shareStrings.slice(0, 3), newToken: NEW_TOKEN }, USER_ID), 409, 'ROTATION_IN_PROGRESS');
    });

    // -----------------------------------------------------------------------
    // 8. Cross-org safety: valid shares for org A submitted to org B → 422
    // -----------------------------------------------------------------------
    it('cross-org safety: shares for org A submitted to org B → canary mismatch → 422', async () => {
      const ORG_A = 'org-cross-a';
      const ORG_B = 'org-cross-b';

      // Build vault canary for org B
      const { canaryCiphertext, canaryExpected } = await buildRealVaultWithShares(ORG_B);
      // Build shares using org A's K_derived
      const { shareStrings: orgAShares } = await buildRealVaultWithShares(ORG_A);

      h.seedActiveOrg(ORG_B, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      await expect(h.service.recover(ORG_B, { shares: orgAShares.slice(0, 3), newToken: NEW_TOKEN }, USER_ID)).rejects.toMatchObject({ status: 422 });

      expect(h.vaultClient.transitRotateKey).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // 9. Advisory lock acquired and released in finally even on error
    // -----------------------------------------------------------------------
    it('advisory lock released in finally even when canary fails', async () => {
      const { canaryCiphertext, canaryExpected } = await buildRealVaultWithShares(ORG_ID);
      const { shareStrings: wrongShares } = await buildRealVaultWithShares('org-wrong-999');
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      await expect(h.service.recover(ORG_ID, { shares: wrongShares.slice(0, 3), newToken: NEW_TOKEN }, USER_ID)).rejects.toBeDefined();

      const queryCalls = (h.dataSource.query as jest.Mock).mock.calls as Array<[string, unknown[]]>;
      const lockCall = queryCalls.find(([sql]) => sql.includes('pg_try_advisory_lock'));
      const unlockCall = queryCalls.find(([sql]) => sql.includes('pg_advisory_unlock'));
      expect(lockCall).toBeDefined();
      expect(unlockCall).toBeDefined();
    });
  });

  // -------------------------------------------------------------------------
  // Phase 6.7 — migrate
  // -------------------------------------------------------------------------

  describe('migrate', () => {
    const ORG_ID = 'org-migrate-1';
    const USER_ID = 'user-migrate-1';

    beforeEach(() => {
      // Default: update returns { affected: 1 } (claim succeeds)
      h.repos.secretRefWrite.update.mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] });
      // Default: save() for audit log
      h.repos.secretAccessLogWrite.save.mockResolvedValue({} as unknown as SecretAccessLog);
      // Default: vaultClient.kvWriteVersion returns new version
      h.vaultClient.kvWriteVersion.mockResolvedValue({ version: 2 });
      // Default: vaultClient.kvReadVersion returns plaintext
      h.vaultClient.kvReadVersion.mockResolvedValue({ value: 'super-secret-plaintext', version: 1 });
      // Default: transitEncrypt returns wrapped DEK ciphertext
      h.vaultClient.transitEncrypt.mockResolvedValue('vault:v2:WRAPPED_DEK_NEW');
      // Default: kvDestroyVersions is best-effort (resolved)
      h.vaultClient.kvDestroyVersions.mockResolvedValue(undefined);
      // Default: kvRollback is a no-op
      h.vaultClient.kvRollback.mockResolvedValue(undefined);
    });

    /** A Vault KV and Transit that remember, so that what was written can be read back. */
    function rememberVault(plaintexts: Record<string, string>): Map<string, string> {
      const kv = new Map(Object.entries(plaintexts));
      h.vaultClient.kvReadVersion.mockImplementation((path) => (kv.has(path) ? Promise.resolve({ value: kv.get(path)!, version: 1 }) : Promise.reject(new NotFoundException(path))));
      h.vaultClient.kvWriteVersion.mockImplementation((path, value) => {
        kv.set(path, value);
        return Promise.resolve({ version: 1 });
      });
      h.vaultClient.transitEncrypt.mockImplementation((_key, plain) => Promise.resolve(`vault:v1:${Buffer.from(plain).toString('base64')}`));
      h.vaultClient.transitDecrypt.mockImplementation((_key, sealed) => Promise.resolve(Buffer.from(sealed.split(':')[2], 'base64')));
      return kv;
    }
    async function taskEnded(): Promise<Record<string, unknown>> {
      for (let i = 0; i < 100; i++) {
        const end = h.vaultEventBus.publish.mock.calls.find(([, event]) => event === 'migration.completed' || event === 'migration.failed');
        if (end) {
          await new Promise((resolve) => setImmediate(resolve));
          return { event: end[1], ...end[2] };
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      throw new Error('the migration did not end');
    }
    const phase1 = (secretRefId: string) => h.seedSecretRef(ORG_ID, { secretRefId, migrationState: SecretRefMigrationStateENUM.PHASE1, wrappedDek: undefined, kekVersion: undefined, vaultPath: `orgs/${ORG_ID}/${secretRefId}` });
    function seedUnlocked(): void {
      const orgVault = h.seedActiveOrg(ORG_ID);
      h.kDerivedCache.put(ORG_ID, orgVault.kekVersion, Buffer.alloc(32, 0x42));
    }

    // -----------------------------------------------------------------------
    // 1. PHASE1 ref → PHASE2: a new path, one transaction, then the plaintext goes
    // -----------------------------------------------------------------------
    it('writes the encrypted value to a new path, moves the ref to it, and lists the plaintext to be destroyed', async () => {
      seedUnlocked();
      const ref = phase1('ref-1');
      const oldPath = ref.vaultPath;
      const kv = rememberVault({ [oldPath]: 'super-secret-plaintext' });

      const result = await h.service.migrate(ORG_ID, USER_ID);
      expect(result).toEqual({ operationId: expect.any(String) as string });
      await expect(taskEnded()).resolves.toMatchObject({ event: 'migration.completed', migrated: 1, failed: 0, total: 1, operationId: result.operationId });

      expect(ref).toMatchObject({ migrationState: 'PHASE2', kekVersion: 1, wrappedDek: expect.stringMatching(/^vault:v1:/) as string });
      expect(ref.vaultPath).not.toBe(oldPath);
      expect(kv.get(oldPath)).toBe('super-secret-plaintext'); // never overwritten
      expect(kv.get(ref.vaultPath)).not.toContain('super-secret-plaintext');
      expect(h.values.claim).toHaveBeenCalledWith(expect.anything(), ORG_ID, ref.vaultPath);
      expect(h.values.discard).toHaveBeenCalledWith(expect.anything(), ORG_ID, oldPath, true);
      expect(h.values.purge).not.toHaveBeenCalled(); // its time comes later (svc-919-05)
      h.expectAuditLog({ organizationId: ORG_ID, action: SecretAccessActionENUM.MIGRATION_WRAP, succeeded: true, secretRefId: 'ref-1' });
    });

    // -----------------------------------------------------------------------
    // 2. Re-entrant: already-PHASE2 refs skipped
    // -----------------------------------------------------------------------
    it('re-entrant: returns operationId; background task does no vault I/O when PHASE1 list is empty', async () => {
      const orgVault = h.seedActiveOrg(ORG_ID);
      h.kDerivedCache.put(ORG_ID, orgVault.kekVersion, Buffer.alloc(32, 0x42));

      h.seedSecretRef(ORG_ID); // PHASE2

      const result = await h.service.migrate(ORG_ID, USER_ID);

      expect(typeof result.operationId).toBe('string');

      // Flush background task
      await new Promise((resolve) => setImmediate(resolve));

      expect(h.vaultClient.kvReadVersion).not.toHaveBeenCalled();
      expect(h.vaultClient.kvWriteVersion).not.toHaveBeenCalled();
      expect(h.repos.secretRefWrite.update).not.toHaveBeenCalled();
      expect(h.repos.secretAccessLogWrite.save).not.toHaveBeenCalled();

      // migration.completed with migrated=0
      const completedCall = h.vaultEventBus.publish.mock.calls.find(([, event]) => event === 'migration.completed');
      expect(completedCall).toBeDefined();
      if (!completedCall) throw new Error('completedCall not found');
      expect(completedCall[2]).toMatchObject({ migrated: 0 });
    });

    // -----------------------------------------------------------------------
    // 3. The ref changed meanwhile
    // -----------------------------------------------------------------------
    it('leaves a ref alone that got a new value or was deleted meanwhile', async () => {
      seedUnlocked();
      const ref = phase1('ref-1');
      rememberVault({ [ref.vaultPath]: 'old value' });
      const before = { ...ref };
      h.repos.secretRefWrite.update.mockResolvedValue({ affected: 0, raw: [], generatedMaps: [] });

      await h.service.migrate(ORG_ID, USER_ID);
      await expect(taskEnded()).resolves.toMatchObject({ event: 'migration.completed', migrated: 0, failed: 0 });

      expect(ref).toEqual(before);
      // Its value is not ours to destroy, and the new path stays listed for the sweep.
      expect(h.values.discard).not.toHaveBeenCalled();
      expect(h.values.purge).not.toHaveBeenCalled();
      expect(h.values.claim).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // 4. A failure at any step leaves the ref as it was, and the others go on
    // -----------------------------------------------------------------------
    it.each<[string, () => void]>([
      ['the new value cannot be written', () => h.vaultClient.kvWriteVersion.mockRejectedValueOnce(new Error('down'))],
      ['Transit fails', () => h.vaultClient.transitEncrypt.mockRejectedValueOnce(new Error('down'))],
      ['the new value does not read back', () => h.vaultClient.transitDecrypt.mockResolvedValueOnce(Buffer.alloc(80, 1))],
      ['the transaction fails', () => h.dataSource.transaction.mockRejectedValueOnce(new Error('down'))],
    ])('%s: the ref stays PHASE1 with its plaintext, and the others are migrated', async (_, breakIt) => {
      seedUnlocked();
      const refs = [phase1('ref-1'), phase1('ref-2')];
      const kv = rememberVault({ [refs[0].vaultPath]: 'one', [refs[1].vaultPath]: 'two' });
      breakIt();

      await h.service.migrate(ORG_ID, USER_ID);
      await expect(taskEnded()).resolves.toMatchObject({ event: 'migration.completed', migrated: 1, failed: 1 });

      const [failed] = refs.filter((r) => r.migrationState === SecretRefMigrationStateENUM.PHASE1);
      expect(kv.get(failed.vaultPath)).toMatch(/^(one|two)$/);
      expect(h.values.purge).not.toHaveBeenCalledWith(ORG_ID, failed.vaultPath);
      h.expectAuditLog({ organizationId: ORG_ID, action: SecretAccessActionENUM.MIGRATION_WRAP, succeeded: false, secretRefId: failed.secretRefId });
    });

    // -----------------------------------------------------------------------
    // 6. Cache empty → migrate fails fast (VAULT_LOCKED)
    // -----------------------------------------------------------------------
    it('fails fast with ConflictException when K_derived is not cached (vault locked)', async () => {
      h.seedActiveOrg(ORG_ID);
      // Do NOT seed any K_derived in cache

      await expect(h.service.migrate(ORG_ID, USER_ID)).rejects.toThrow('VAULT_LOCKED');
      // No SecretRef queries or mutations
      expect(h.repos.secretRefWrite.find).not.toHaveBeenCalled();
      expect(h.repos.secretRefWrite.update).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // 7. No PHASE1 refs → no-op: operationId returned, no vault/DB side-effects
    // -----------------------------------------------------------------------
    it('no-op: returns operationId and background task does not touch vault or DB when no PHASE1 refs exist', async () => {
      const orgVault = h.seedActiveOrg(ORG_ID);
      h.kDerivedCache.put(ORG_ID, orgVault.kekVersion, Buffer.alloc(32, 0x42));
      h.repos.secretRefRead.find.mockResolvedValue([]);

      const result = await h.service.migrate(ORG_ID, USER_ID);

      expect(typeof result.operationId).toBe('string');
      expect(result.operationId.length).toBeGreaterThan(0);
      // No legacy shape
      expect(result).not.toHaveProperty('migratedCount');
      expect(result).not.toHaveProperty('skippedCount');
      expect(result).not.toHaveProperty('failedCount');

      // Flush background task
      await new Promise((resolve) => setImmediate(resolve));

      expect(h.vaultClient.kvReadVersion).not.toHaveBeenCalled();
      expect(h.repos.secretRefWrite.update).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // 8. SVC-BUG-312 — migrate holds the EXCLUSIVE rotation lock, so that a
    //    migration and a KEK rotation do not run at the same time.
    // -----------------------------------------------------------------------
    it('a preview that nobody committed does not block the migration: new PHASE2 refs are under the key in use', async () => {
      // It was refused before, because the ref would have been left out of the
      // rotation. A commit now looks for such refs until there are none.
      const orgVault = h.seedActiveOrg(ORG_ID, { kekVersion: 1, pendingKekVersion: 2 });
      h.kDerivedCache.put(ORG_ID, orgVault.kekVersion, Buffer.alloc(32, 0x42));
      const ref = phase1('ref-1');
      rememberVault({ [ref.vaultPath]: 'one' });

      await h.service.migrate(ORG_ID, USER_ID);
      await expect(taskEnded()).resolves.toMatchObject({ migrated: 1 });
      expect(ref.kekVersion).toBe(1);
    });

    it('acquires the exclusive rotation lock and releases it only after the background task completes', async () => {
      const orgVault = h.seedActiveOrg(ORG_ID);
      h.kDerivedCache.put(ORG_ID, orgVault.kekVersion, Buffer.alloc(32, 0x42));
      h.repos.secretRefRead.find.mockResolvedValue([]); // no PHASE1 refs → fast task

      await h.service.migrate(ORG_ID, USER_ID);
      await new Promise((resolve) => setImmediate(resolve));

      const queryCalls = h.dataSource.query.mock.calls as Array<[string]>;
      const lockIdx = queryCalls.findIndex(([sql]) => sql.includes('pg_try_advisory_lock'));
      const unlockIdx = queryCalls.findIndex(([sql]) => sql.includes('pg_advisory_unlock'));
      expect(lockIdx).toBeGreaterThanOrEqual(0);
      // The unlock lands only after the TRANSFERRED task's finally runs — i.e. the
      // lock is held across the whole migration, not released synchronously in migrate().
      expect(unlockIdx).toBeGreaterThan(lockIdx);
    });

    // -----------------------------------------------------------------------
    // 9. SVC-BUG-312 lock-leak regression — the migration task's FIRST await
    //    (secretRefRead.find) rejecting (read-replica failover / pool
    //    exhaustion / transient DB error) MUST still release the TRANSFERRED
    //    exclusive lock. Pre-fix, find() + the migration.started publish lived
    //    OUTSIDE runMigrationTask's try, so a reject there escaped BEFORE the
    //    try → the finally never ran → pg_advisory_lock leaked permanently,
    //    deadlocking every subsequent rotation/migration/Phase-2 write org-wide
    //    (409 ROTATION_IN_PROGRESS). find() now lives INSIDE the try, so the
    //    finally always releases the lock (and zeroes kDerived).
    // RED-PROOF: this test FAILS against the pre-fix code (no pg_advisory_unlock,
    // no migration.failed) and PASSES after the reorder.
    // -----------------------------------------------------------------------
    it('releases the transferred exclusive lock when the background task first await (finding the refs) rejects', async () => {
      const orgVault = h.seedActiveOrg(ORG_ID);
      h.kDerivedCache.put(ORG_ID, orgVault.kekVersion, Buffer.alloc(32, 0x42));

      // The migration task's first await rejects — simulate a read-replica
      // failover / connection-pool exhaustion / transient DB error.
      h.repos.secretRefWrite.find.mockRejectedValue(new Error('read replica failover'));

      // migrate() still returns 202 immediately (the task is fire-and-forget).
      const result = await h.service.migrate(ORG_ID, USER_ID);
      expect(typeof result.operationId).toBe('string');

      // Flush the microtask queue so runMigrationTask runs, its first await
      // rejects, and its finally executes the async lock release.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      const queryCalls = h.dataSource.query.mock.calls as Array<[string]>;
      // The lock WAS acquired (migrate ran the probe) ...
      expect(queryCalls.some(([sql]) => sql.includes('pg_try_advisory_lock'))).toBe(true);
      // ... and — the regression assertion — it was RELEASED despite the reject.
      // Pre-fix (find() outside the task's try) the finally never ran → NO unlock
      // → this expectation FAILS and the lock leaks permanently.
      expect(queryCalls.some(([sql]) => sql.includes('pg_advisory_unlock'))).toBe(true);

      // The reject was funneled through the task's try/catch (not an escape before
      // it): migration.failed is published, proving the finally path executed.
      const failedCall = h.vaultEventBus.publish.mock.calls.find(([, event]) => event === 'migration.failed');
      expect(failedCall).toBeDefined();
    });
  });

  // -------------------------------------------------------------------------
  // Phase 8 — resolveSecretsForRun
  // -------------------------------------------------------------------------

  describe('resolveSecretsForRun', () => {
    const ORG_ID = 'org-resolve-test';
    const RUN_ID = 'run-uuid-1234';
    const KEK_VERSION = 1;

    // A deterministic 32-byte K_derived for tests.
    const K_DERIVED = Buffer.alloc(32, 0x55);

    // Helper: build a packed AES-GCM ciphertext of `plaintext` under `key`.
    function buildValueCt(plaintext: string, key: Buffer): string {
      const ct = aesGcmEncrypt(Buffer.from(plaintext, 'utf8'), key);
      return packAesGcm(ct);
    }

    // Helper: build a packed inner blob (DEK encrypted under K_derived).
    function buildInnerBlob(dek: Buffer, kDerived: Buffer): string {
      const ct = aesGcmEncrypt(dek, kDerived);
      return packAesGcm(ct);
    }

    beforeEach(() => {
      // Default: audit log save succeeds.
      h.repos.secretAccessLogWrite.save.mockResolvedValue({} as unknown as SecretAccessLog);
      // Default: vault client tokenCreate returns a child token.
      h.vaultClient.tokenCreate.mockResolvedValue({ clientToken: 'child-token' });
    });

    // -----------------------------------------------------------------------
    // 1. Cloud runner happy path — 3 PHASE2 refs, returns plaintext map
    // -----------------------------------------------------------------------
    it('cloud runner happy path: resolves 3 PHASE2 refs and returns plaintext map', async () => {
      h.seedActiveOrg(ORG_ID);
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, K_DERIVED);

      // Build real encrypted data for 3 refs.
      const plaintexts = ['secret-value-1', 'secret-value-2', 'secret-value-3'];
      const deks = [Buffer.alloc(32, 0xaa), Buffer.alloc(32, 0xbb), Buffer.alloc(32, 0xcc)];
      const innerBlobs = deks.map((dek) => buildInnerBlob(dek, K_DERIVED));
      const valueCts = plaintexts.map((pt, i) => buildValueCt(pt, deks[i]));

      // Seed 3 PHASE2 refs.
      const refs = [0, 1, 2].map((i) =>
        h.seedSecretRef(ORG_ID, {
          secretRefId: `ref-${i}`,
          migrationState: SecretRefMigrationStateENUM.PHASE2,
          wrappedDek: `vault:v1:WRAPPED_${i}`,
          kekVersion: KEK_VERSION,
          vaultPath: `${ORG_ID}/ref-${i}`,
        }),
      );

      // transitDecrypt returns the inner blob buffer for each ref.
      h.vaultClient.transitDecrypt.mockResolvedValueOnce(Buffer.from(innerBlobs[0], 'utf8')).mockResolvedValueOnce(Buffer.from(innerBlobs[1], 'utf8')).mockResolvedValueOnce(Buffer.from(innerBlobs[2], 'utf8'));

      // kvReadVersion returns the value ciphertext for each ref.
      h.vaultClient.kvReadVersion.mockResolvedValueOnce({ value: valueCts[0], version: 2 }).mockResolvedValueOnce({ value: valueCts[1], version: 2 }).mockResolvedValueOnce({ value: valueCts[2], version: 2 });

      const result = await h.service.resolveSecretsForRun(
        RUN_ID,
        refs.map((r) => r.secretRefId),
        {},
      );

      expect(result.secrets['ref-0']).toBe('secret-value-1');
      expect(result.secrets['ref-1']).toBe('secret-value-2');
      expect(result.secrets['ref-2']).toBe('secret-value-3');

      // DEK_UNWRAP audit log emitted for each ref.
      for (const ref of refs) {
        h.expectAuditLog({ action: SecretAccessActionENUM.DEK_UNWRAP, secretRefId: ref.secretRefId, succeeded: true });
      }
    });

    // -----------------------------------------------------------------------
    // 2. Cache miss for PHASE2 ref → 503 VAULT_LOCKED, no plaintext in response
    // -----------------------------------------------------------------------
    it('cache miss: throws 503 VAULT_LOCKED and logs KEK_VERIFY failure', async () => {
      h.seedActiveOrg(ORG_ID);
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });
      // Do NOT populate cache — kDerivedCache is cold.

      const ref = h.seedSecretRef(ORG_ID, {
        secretRefId: 'ref-cache-miss',
        migrationState: SecretRefMigrationStateENUM.PHASE2,
        wrappedDek: 'vault:v1:WRAPPED',
        kekVersion: KEK_VERSION,
      });

      await expect(h.service.resolveSecretsForRun(RUN_ID, [ref.secretRefId], {})).rejects.toMatchObject({ status: 503, message: 'VAULT_LOCKED' });

      h.expectAuditLog({
        action: SecretAccessActionENUM.KEK_VERIFY,
        secretRefId: ref.secretRefId,
        succeeded: false,
        errorReason: 'cache-miss-on-resolve',
      });

      // No plaintext ever returned — vault client should not have been called for decryption.
      expect(h.vaultClient.transitDecrypt).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // 3. Vault Transit error → 503 VAULT_UNREACHABLE
    // -----------------------------------------------------------------------
    it('vault transit error: throws 503 VAULT_UNREACHABLE when transitDecrypt fails', async () => {
      h.seedActiveOrg(ORG_ID);
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, K_DERIVED);

      const ref = h.seedSecretRef(ORG_ID, {
        secretRefId: 'ref-transit-fail',
        migrationState: SecretRefMigrationStateENUM.PHASE2,
        wrappedDek: 'vault:v1:WRAPPED',
        kekVersion: KEK_VERSION,
      });

      h.vaultClient.transitDecrypt.mockRejectedValueOnce(new Error('connection refused'));

      await expect(h.service.resolveSecretsForRun(RUN_ID, [ref.secretRefId], {})).rejects.toMatchObject({ status: 503, message: 'VAULT_UNREACHABLE' });
    });

    // -----------------------------------------------------------------------
    // 4. PHASE1 ref — reads plaintext directly from KV, logs PHASE1_FALLBACK
    // -----------------------------------------------------------------------
    it('PHASE1 ref: reads plaintext from KV directly and logs PHASE1_FALLBACK', async () => {
      h.seedActiveOrg(ORG_ID);
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });

      const ref = h.seedSecretRef(ORG_ID, {
        secretRefId: 'ref-phase1',
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        wrappedDek: undefined,
        kekVersion: undefined,
        vaultPath: `${ORG_ID}/ref-phase1`,
      });

      h.vaultClient.kvReadVersion.mockResolvedValueOnce({ value: 'plaintext-phase1', version: 1 });

      const result = await h.service.resolveSecretsForRun(RUN_ID, [ref.secretRefId], {});

      expect(result.secrets['ref-phase1']).toBe('plaintext-phase1');

      h.expectAuditLog({
        action: SecretAccessActionENUM.PHASE1_FALLBACK,
        secretRefId: ref.secretRefId,
        succeeded: true,
      });

      // No Transit decrypt — plaintext came from KV directly.
      expect(h.vaultClient.transitDecrypt).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // 5. MIGRATING ref → 503 MIGRATION_IN_PROGRESS for the entire call
    // -----------------------------------------------------------------------
    it('MIGRATING ref: throws 503 MIGRATION_IN_PROGRESS for entire call', async () => {
      h.seedActiveOrg(ORG_ID);
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });

      const ref = h.seedSecretRef(ORG_ID, {
        secretRefId: 'ref-migrating',
        migrationState: SecretRefMigrationStateENUM.MIGRATING,
        wrappedDek: undefined,
        kekVersion: undefined,
      });

      await expect(h.service.resolveSecretsForRun(RUN_ID, [ref.secretRefId], {})).rejects.toMatchObject({ status: 503, message: 'MIGRATION_IN_PROGRESS' });

      expect(h.vaultClient.kvReadVersion).not.toHaveBeenCalled();
      expect(h.vaultClient.transitDecrypt).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // 6. Per-ref org mismatch → 403 ForbiddenException
    // -----------------------------------------------------------------------
    it('per-ref org mismatch: throws 403 when SecretRef belongs to a different org', async () => {
      h.seedActiveOrg(ORG_ID);
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });

      // Seed a ref that belongs to a different org than the run.
      const ref = h.seedSecretRef('different-org', {
        secretRefId: 'ref-wrong-org',
        migrationState: SecretRefMigrationStateENUM.PHASE2,
        wrappedDek: 'vault:v1:WRAPPED',
        kekVersion: KEK_VERSION,
      });

      // The query is scoped to the org already; this is the check behind it.
      h.repos.secretRefWrite.find.mockResolvedValue([ref]);
      await expect(h.service.resolveSecretsForRun(RUN_ID, [ref.secretRefId], {})).rejects.toMatchObject({ status: 403 });

      expect(h.vaultClient.transitDecrypt).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // 7. On-prem runner identity mismatch → 403 RUNNER_ORG_MISMATCH
    // -----------------------------------------------------------------------
    it('on-prem runner org mismatch: throws 403 RUNNER_ORG_MISMATCH when boundOrganizationId differs', async () => {
      h.seedActiveOrg(ORG_ID);
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });

      const runner = { boundOrganizationId: 'wrong-org-id' };

      // No refs needed — check happens before ref loading.
      h.repos.secretRefWrite.find.mockResolvedValue([]);

      await expect(h.service.resolveSecretsForRun(RUN_ID, [], runner)).rejects.toMatchObject({ status: 403, message: 'RUNNER_ORG_MISMATCH' });
    });

    // -----------------------------------------------------------------------
    // 8. Cloud runner with boundOrganizationId == null → passes through
    // -----------------------------------------------------------------------
    it('cloud runner (boundOrganizationId null): no runner-org check applied, resolves empty secrets', async () => {
      h.seedActiveOrg(ORG_ID);
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });

      h.repos.secretRefWrite.find.mockResolvedValue([]);

      const result = await h.service.resolveSecretsForRun(RUN_ID, [], { boundOrganizationId: null });

      expect(result).toEqual({ secrets: {} });
    });

    // -----------------------------------------------------------------------
    // 9. MissingOrgFilter guard contract — bootstrap FlowRun lookup carries
    //    the @cross-org: marker; SecretRef lookup is scoped by orgId.
    // -----------------------------------------------------------------------
    it('FlowRun lookup carries the @cross-org: marker so the MissingOrgFilter guard allows it', async () => {
      h.seedActiveOrg(ORG_ID);
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });
      h.repos.secretRefWrite.find.mockResolvedValue([]);

      await h.service.resolveSecretsForRun(RUN_ID, [], {});

      const findArg = (h.repos.flowRunRead.findOne.mock.calls[0]?.[0] ?? {}) as { where?: unknown; comment?: string };
      expect(findArg.where).toEqual({ flowRunId: RUN_ID });
      expect(findArg.comment).toMatch(/@cross-org:/);
    });

    it('SecretRef lookup is scoped by organizationId (defense-in-depth)', async () => {
      h.seedActiveOrg(ORG_ID);
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, K_DERIVED);
      // Seed the requested ref so the resolve completes (svc-flows-runs-6 now
      // throws SECRET_REF_NOT_FOUND when a requested id is absent).
      const dek = Buffer.alloc(32, 0xaa);
      h.seedSecretRef(ORG_ID, {
        secretRefId: 'ref-x',
        migrationState: SecretRefMigrationStateENUM.PHASE2,
        wrappedDek: 'vault:v1:WRAPPED_X',
        kekVersion: KEK_VERSION,
        vaultPath: `${ORG_ID}/ref-x`,
      });
      h.vaultClient.transitDecrypt.mockResolvedValueOnce(Buffer.from(buildInnerBlob(dek, K_DERIVED), 'utf8'));
      h.vaultClient.kvReadVersion.mockResolvedValueOnce({ value: buildValueCt('v', dek), version: 2 });

      await h.service.resolveSecretsForRun(RUN_ID, ['ref-x'], {});

      const findArg = (h.repos.secretRefWrite.find.mock.calls[0]?.[0] ?? {}) as { where?: { organizationId?: string } };
      expect(findArg.where?.organizationId).toBe(ORG_ID);
    });

    it('throws 400 SECRET_REF_NOT_FOUND (with missing ids) when a requested ref is absent or cross-org (svc-flows-runs-6)', async () => {
      h.seedActiveOrg(ORG_ID);
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });
      // Only ref-present exists in this org; ref-missing does not (deleted / cross-org).
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, K_DERIVED);
      const dek = Buffer.alloc(32, 0xaa);
      h.seedSecretRef(ORG_ID, {
        secretRefId: 'ref-present',
        migrationState: SecretRefMigrationStateENUM.PHASE2,
        wrappedDek: 'vault:v1:WRAPPED_P',
        kekVersion: KEK_VERSION,
        vaultPath: `${ORG_ID}/ref-present`,
      });
      h.vaultClient.transitDecrypt.mockResolvedValue(Buffer.from(buildInnerBlob(dek, K_DERIVED), 'utf8'));
      h.vaultClient.kvReadVersion.mockResolvedValue({ value: buildValueCt('v', dek), version: 2 });

      const rejection = await h.service.resolveSecretsForRun(RUN_ID, ['ref-present', 'ref-missing'], {}).then(
        () => {
          throw new Error('expected rejection');
        },
        (e: unknown) => e as { status?: number; response?: { code?: string; missingIds?: string[] } },
      );
      expect(rejection.status).toBe(400);
      expect(rejection.response?.code).toBe('SECRET_REF_NOT_FOUND');
      expect(rejection.response?.missingIds).toEqual(['ref-missing']);
    });

    // -----------------------------------------------------------------------
    // 10. Vault has no data at the SecretRef's vaultPath →
    //     422 SECRET_VALUE_MISSING with the offending secretRefId.
    // -----------------------------------------------------------------------
    it('PHASE1 ref: Vault 404 → 422 SECRET_VALUE_MISSING with secretRefId, audits failure', async () => {
      h.seedActiveOrg(ORG_ID);
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });

      const ref = h.seedSecretRef(ORG_ID, {
        secretRefId: 'ref-phase1-missing',
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        wrappedDek: undefined,
        kekVersion: undefined,
        vaultPath: `${ORG_ID}/ref-phase1-missing`,
      });

      h.vaultClient.kvReadVersion.mockRejectedValueOnce(new NotFoundException('Vault has no data at the requested path'));

      const rejection = await h.service.resolveSecretsForRun(RUN_ID, [ref.secretRefId], {}).then(
        () => {
          throw new Error('expected rejection');
        },
        (e: unknown) => e as { status?: number; response?: { code?: string; secretRefId?: string } },
      );
      expect(rejection.status).toBe(422);
      expect(rejection.response).toMatchObject({ code: 'SECRET_VALUE_MISSING', secretRefId: 'ref-phase1-missing' });

      h.expectAuditLog({
        action: SecretAccessActionENUM.PHASE1_FALLBACK,
        secretRefId: ref.secretRefId,
        succeeded: false,
        errorReason: 'vault-path-missing',
      });
    });

    it('PHASE1 ref: 422 SECRET_VALUE_MISSING body does NOT leak the Vault storage path (audit svc-Vuln-5)', async () => {
      // Storage-topology fields (vaultPath, kekVersion, etc.) MUST NOT appear
      // in any HttpException body — the global exception filter spreads the
      // body into the response, so anything thrown here is user-visible.
      h.seedActiveOrg(ORG_ID);
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });
      const ref = h.seedSecretRef(ORG_ID, {
        secretRefId: 'ref-phase1-leak',
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        wrappedDek: undefined,
        kekVersion: undefined,
        vaultPath: `${ORG_ID}/ref-phase1-leak`,
      });
      h.vaultClient.kvReadVersion.mockRejectedValueOnce(new NotFoundException('Vault has no data at the requested path'));

      let captured: unknown = null;
      try {
        await h.service.resolveSecretsForRun(RUN_ID, [ref.secretRefId], {});
      } catch (err) {
        captured = err;
      }
      expect(captured).not.toBeNull();
      const response = (captured as { response?: Record<string, unknown> }).response ?? {};
      expect(response).not.toHaveProperty('vaultPath');
      expect(JSON.stringify(response)).not.toContain(`${ORG_ID}/ref-phase1-leak`);
    });

    it('PHASE2 ref: Vault 404 on value read → 422 SECRET_VALUE_MISSING (not 503 VAULT_UNREACHABLE)', async () => {
      h.seedActiveOrg(ORG_ID);
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, K_DERIVED);

      const ref = h.seedSecretRef(ORG_ID, {
        secretRefId: 'ref-phase2-missing',
        migrationState: SecretRefMigrationStateENUM.PHASE2,
        wrappedDek: 'vault:v1:WRAPPED',
        kekVersion: KEK_VERSION,
        vaultPath: `${ORG_ID}/ref-phase2-missing`,
      });

      // transitDecrypt succeeds (returns a buffer), kvReadVersion 404s.
      h.vaultClient.transitDecrypt.mockResolvedValueOnce(Buffer.from(buildInnerBlob(Buffer.alloc(32, 0xaa), K_DERIVED), 'utf8'));
      h.vaultClient.kvReadVersion.mockRejectedValueOnce(new NotFoundException('Vault has no data at the requested path'));

      const rejection = await h.service.resolveSecretsForRun(RUN_ID, [ref.secretRefId], {}).then(
        () => {
          throw new Error('expected rejection');
        },
        (e: unknown) => e as { status?: number; response?: { code?: string; secretRefId?: string } },
      );
      expect(rejection.status).toBe(422);
      expect(rejection.response).toMatchObject({ code: 'SECRET_VALUE_MISSING', secretRefId: 'ref-phase2-missing' });

      h.expectAuditLog({
        action: SecretAccessActionENUM.DEK_UNWRAP,
        secretRefId: ref.secretRefId,
        succeeded: false,
        errorReason: 'vault-path-missing',
      });
    });

    it('PHASE2 ref: 422 SECRET_VALUE_MISSING body does NOT leak the Vault storage path (audit svc-Vuln-5)', async () => {
      h.seedActiveOrg(ORG_ID);
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, K_DERIVED);
      const ref = h.seedSecretRef(ORG_ID, {
        secretRefId: 'ref-phase2-leak',
        migrationState: SecretRefMigrationStateENUM.PHASE2,
        wrappedDek: 'vault:v1:WRAPPED',
        kekVersion: KEK_VERSION,
        vaultPath: `${ORG_ID}/ref-phase2-leak`,
      });
      h.vaultClient.transitDecrypt.mockResolvedValueOnce(Buffer.from(buildInnerBlob(Buffer.alloc(32, 0xaa), K_DERIVED), 'utf8'));
      h.vaultClient.kvReadVersion.mockRejectedValueOnce(new NotFoundException('Vault has no data at the requested path'));

      let captured: unknown = null;
      try {
        await h.service.resolveSecretsForRun(RUN_ID, [ref.secretRefId], {});
      } catch (err) {
        captured = err;
      }
      expect(captured).not.toBeNull();
      const response = (captured as { response?: Record<string, unknown> }).response ?? {};
      expect(response).not.toHaveProperty('vaultPath');
      expect(JSON.stringify(response)).not.toContain(`${ORG_ID}/ref-phase2-leak`);
    });

    // -----------------------------------------------------------------------
    // Run-state gating — RUN_NOT_ACTIVE
    // -----------------------------------------------------------------------
    it('throws ForbiddenException when FlowRun status is not RUNNING', async () => {
      const flowRun = {
        flowRunId: 'run-done',
        organizationId: ORG_ID,
        status: 'SUCCEEDED',
      } as unknown as FlowRun;
      h.repos.flowRunRead.findOne.mockResolvedValue(flowRun);

      await expect(h.service.resolveSecretsForRun('run-done', ['ref-1'], {})).rejects.toMatchObject({
        status: 403,
        message: 'RUN_NOT_ACTIVE',
      });
    });

    it('throws ForbiddenException when FlowRun status is QUEUED', async () => {
      const flowRun = {
        flowRunId: 'run-queued',
        organizationId: ORG_ID,
        status: 'QUEUED',
      } as unknown as FlowRun;
      h.repos.flowRunRead.findOne.mockResolvedValue(flowRun);

      await expect(h.service.resolveSecretsForRun('run-queued', ['ref-1'], {})).rejects.toMatchObject({
        status: 403,
        message: 'RUN_NOT_ACTIVE',
      });
    });

    it('allows resolve when FlowRun status is RUNNING', async () => {
      const flowRun = {
        flowRunId: 'run-active',
        organizationId: ORG_ID,
        status: 'RUNNING',
      } as unknown as FlowRun;
      h.repos.flowRunRead.findOne.mockResolvedValue(flowRun);
      await expect(h.service.resolveSecretsForRun('run-active', [], {})).resolves.toEqual({ secrets: {} });
    });

    // -----------------------------------------------------------------------
    // V1 — key-material zeroization: the transit-decrypt buffer (innerBlobBuf)
    // is overwritten after use on BOTH the success and error paths (try/finally).
    // -----------------------------------------------------------------------
    it('zeroizes the transit-decrypt buffer after a successful PHASE2 resolve', async () => {
      h.seedActiveOrg(ORG_ID);
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, K_DERIVED);

      const dek = Buffer.alloc(32, 0xaa);
      const innerBlob = buildInnerBlob(dek, K_DERIVED);
      const valueCt = buildValueCt('top-secret', dek);
      const ref = h.seedSecretRef(ORG_ID, { secretRefId: 'ref-z', migrationState: SecretRefMigrationStateENUM.PHASE2, wrappedDek: 'vault:v1:W', kekVersion: KEK_VERSION, vaultPath: `${ORG_ID}/ref-z` });

      // Hold a reference to the EXACT buffer transitDecrypt hands back so we can
      // assert it was zeroed in place after resolve completes.
      const innerBlobBuf = Buffer.from(innerBlob, 'utf8');
      h.vaultClient.transitDecrypt.mockResolvedValueOnce(innerBlobBuf);
      h.vaultClient.kvReadVersion.mockResolvedValueOnce({ value: valueCt, version: 2 });

      const result = await h.service.resolveSecretsForRun(RUN_ID, [ref.secretRefId], {});
      expect(result.secrets['ref-z']).toBe('top-secret');

      // The transit-decrypt buffer must be all-zero after use.
      expect(innerBlobBuf.every((b) => b === 0)).toBe(true);
    });

    it('zeroizes the transit-decrypt buffer even when the value KV read fails mid-chain (try/finally)', async () => {
      h.seedActiveOrg(ORG_ID);
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, K_DERIVED);

      const dek = Buffer.alloc(32, 0xbb);
      const innerBlob = buildInnerBlob(dek, K_DERIVED);
      const ref = h.seedSecretRef(ORG_ID, { secretRefId: 'ref-zerr', migrationState: SecretRefMigrationStateENUM.PHASE2, wrappedDek: 'vault:v1:W', kekVersion: KEK_VERSION, vaultPath: `${ORG_ID}/ref-zerr` });

      const innerBlobBuf = Buffer.from(innerBlob, 'utf8');
      h.vaultClient.transitDecrypt.mockResolvedValueOnce(innerBlobBuf);
      // The value read throws AFTER dek + innerBlobBuf exist — the finally must
      // still zero them.
      h.vaultClient.kvReadVersion.mockRejectedValueOnce(new Error('vault down'));

      await expect(h.service.resolveSecretsForRun(RUN_ID, [ref.secretRefId], {})).rejects.toBeDefined();

      // Zeroized despite the mid-chain throw.
      expect(innerBlobBuf.every((b) => b === 0)).toBe(true);
    });

    // -----------------------------------------------------------------------
    // SVC-SEC-129 — resolveSecretsForRun must FAIL CLOSED on a LOCKED vault (the
    // warm-cache-on-another-pod + PHASE1-plaintext holes), and SVC-SEC-130 — the
    // runner-org mismatch reject must be live for an identity-bound (on-prem) runner.
    // Plus SVC-BUG-010 — the K_derived copy must survive a concurrent rotation.
    // -----------------------------------------------------------------------
    it('SVC-SEC-129: fails closed on a LOCKED vault even with a WARM cache (never decrypts a PHASE2 ref)', async () => {
      h.seedActiveOrg(ORG_ID, { status: OrgVaultStatusENUM.LOCKED });
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });
      // Simulate a pod whose K_derived was NOT evicted by the admin lock (per-pod cache).
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, K_DERIVED);
      const ref = h.seedSecretRef(ORG_ID, { secretRefId: 'ref-locked', migrationState: SecretRefMigrationStateENUM.PHASE2, wrappedDek: 'vault:v1:x', kekVersion: KEK_VERSION });

      await expect(h.service.resolveSecretsForRun(RUN_ID, [ref.secretRefId], {})).rejects.toMatchObject({ status: 503, message: 'VAULT_LOCKED' });
      expect(h.vaultClient.transitDecrypt).not.toHaveBeenCalled(); // gate fired before any decrypt
    });

    it('SVC-SEC-129: fails closed on a LOCKED vault for a PHASE1 ref (never reads plaintext KV)', async () => {
      h.seedActiveOrg(ORG_ID, { status: OrgVaultStatusENUM.LOCKED });
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });
      const ref = h.seedSecretRef(ORG_ID, { secretRefId: 'ref-p1', migrationState: SecretRefMigrationStateENUM.PHASE1, wrappedDek: undefined, kekVersion: undefined });

      await expect(h.service.resolveSecretsForRun(RUN_ID, [ref.secretRefId], {})).rejects.toMatchObject({ status: 503, message: 'VAULT_LOCKED' });
      expect(h.vaultClient.kvReadVersion).not.toHaveBeenCalled(); // PHASE1 plaintext read blocked
    });

    it('SVC-SEC-130: rejects an identity-bound runner whose org != the run org (RUNNER_ORG_MISMATCH)', async () => {
      h.seedActiveOrg(ORG_ID);
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });
      const ref = h.seedSecretRef(ORG_ID, { secretRefId: 'ref-x', migrationState: SecretRefMigrationStateENUM.PHASE2, wrappedDek: 'vault:v1:x', kekVersion: KEK_VERSION });

      await expect(h.service.resolveSecretsForRun(RUN_ID, [ref.secretRefId], { boundOrganizationId: 'a-different-org' })).rejects.toMatchObject({ status: 403, message: 'RUNNER_ORG_MISMATCH' });
      expect(h.vaultClient.transitDecrypt).not.toHaveBeenCalled();
    });

    it('SVC-BUG-010: a concurrent rotation zeroing K_derived mid-resolve does not corrupt the in-flight decrypt', async () => {
      h.seedActiveOrg(ORG_ID);
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });
      const kDerivedLive = Buffer.alloc(32, 0x55); // the live cache buffer the rotation will zero
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, kDerivedLive);

      const plaintext = 'concurrent-run-secret';
      const dek = Buffer.alloc(32, 0xaa);
      const innerBlob = buildInnerBlob(dek, kDerivedLive);
      const valueCt = buildValueCt(plaintext, dek);
      const ref = h.seedSecretRef(ORG_ID, { secretRefId: 'ref-race', migrationState: SecretRefMigrationStateENUM.PHASE2, wrappedDek: 'vault:v1:x', kekVersion: KEK_VERSION, vaultPath: `${ORG_ID}/ref-race` });

      // Suspend inside transitDecrypt on a barrier.
      let release!: () => void;
      const barrier = new Promise<void>((r) => {
        release = r;
      });
      h.vaultClient.transitDecrypt.mockImplementationOnce(async () => {
        await barrier;
        return Buffer.from(innerBlob, 'utf8');
      });
      h.vaultClient.kvReadVersion.mockResolvedValue({ value: valueCt, version: 2 });

      const p = h.service.resolveSecretsForRun(RUN_ID, [ref.secretRefId], {});
      await new Promise((r) => setImmediate(r)); // reach the suspended transitDecrypt

      // The end of a concurrent rotation wipes the cached key of the version before.
      h.kDerivedCache.dropBelow(ORG_ID, KEK_VERSION + 1);
      kDerivedLive.fill(0);

      release();
      const result = await p;
      expect(result.secrets['ref-race']).toBe(plaintext); // used the OWNED copy, not the zeroed cache buffer
    });
  });
});
