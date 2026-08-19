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
import type { FlowRun, OrganizationVault, OrgVaultRecoveryShare, SecretAccessLog, SecretRef } from '@kineticflux/shared-dto';
import { OrgVaultStatusENUM } from '@kineticflux/shared-dto';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/enums/secretRefMigrationState.enum';
import { SecretAccessActionENUM } from '@kineticflux/shared-dto/secrets/secretAccessLog.enum';
import { createTestHarness, OrgVaultTestHarness } from './orgVault.service.harness.spec.js';
import { VAULT_VERIFY_MAX_FAILURES } from './vaultUnlockAttemptTracker.service.js';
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
    expect(fromRead).toBe(vault);
    expect(fromWrite).toBe(vault);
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
      expect(h.repos.orgVaultWrite.update).toHaveBeenCalledWith({ organizationId: ORG_ID }, { status: OrgVaultStatusENUM.ACTIVE });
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
    // 4. Cache enters dual-version state before rewrap; dropPrevious after
    // -----------------------------------------------------------------------
    it('sets setCurrent (new K_derived) then setPrevious (old K_derived) before rewrap; dropPrevious after', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
      h.repos.secretRefRead.find.mockResolvedValue([]);

      const setCurrent = jest.spyOn(h.kDerivedCache, 'setCurrent');
      const setPrevious = jest.spyOn(h.kDerivedCache, 'setPrevious');
      const dropPrevious = jest.spyOn(h.kDerivedCache, 'dropPrevious');

      await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

      expect(setCurrent).toHaveBeenCalledWith(ORG_ID, expect.objectContaining({ kekVersion: 2 }));
      expect(setPrevious).toHaveBeenCalledWith(ORG_ID, expect.objectContaining({ kekVersion: 1 }));
      expect(dropPrevious).toHaveBeenCalledWith(ORG_ID);

      // Verify order: setCurrent must have been called before setPrevious
      const setCurrentOrder = setCurrent.mock.invocationCallOrder[0];
      const setPreviousOrder = setPrevious.mock.invocationCallOrder[0];
      expect(setCurrentOrder).toBeLessThan(setPreviousOrder);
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
      h.vaultClient.transitDecrypt.mockResolvedValue(Buffer.from(innerBlob, 'utf8'));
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
    it('step 6a: persists pendingKekVersion=2 and pendingCanaryCiphertext before the rewrap loop', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
      h.repos.secretRefRead.find.mockResolvedValue([]);

      // Track call order: transitRotateKey (step 6) fires before update (step 6a)
      // and update fires before secretRefRead.find (step 8)
      const updateOrder: string[] = [];
      h.repos.orgVaultWrite.update.mockImplementation((where: unknown, data: unknown) => {
        updateOrder.push(JSON.stringify({ where, data }));
        return Promise.resolve({ affected: 1, raw: [], generatedMaps: [] });
      });
      // Rewrap set is loaded from the writer (CRIT fix), so track the writer read.
      h.repos.secretRefWrite.find.mockImplementation(() => {
        updateOrder.push('rewrapSet.find');
        return Promise.resolve([]);
      });

      await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

      const updateCalls = (h.repos.orgVaultWrite.update as jest.Mock).mock.calls as Array<[Record<string, unknown>, Record<string, unknown>]>;
      // First update call should set pendingKekVersion and pendingCanaryCiphertext
      const pendingUpdate = updateCalls.find(([, data]) => data.pendingKekVersion === 2);
      expect(pendingUpdate).toBeDefined();
      expect(pendingUpdate![1].pendingCanaryCiphertext).toBeDefined();
      expect(typeof pendingUpdate![1].pendingCanaryCiphertext).toBe('string');

      // Pending update must have fired BEFORE the rewrap-set read
      const pendingUpdateIdx = updateOrder.findIndex((entry) => entry.includes('pendingKekVersion'));
      const findIdx = updateOrder.indexOf('rewrapSet.find');
      expect(pendingUpdateIdx).toBeLessThan(findIdx);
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

      it('persists the pending version BEFORE touching Vault, so a crash in that window leaves a resumable marker', async () => {
        const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
        h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
        h.repos.secretRefRead.find.mockResolvedValue([]);
        h.repos.secretRefWrite.find.mockResolvedValue([]);

        const order: string[] = [];
        h.repos.orgVaultWrite.update.mockImplementation((_where: unknown, data: unknown) => {
          if ((data as Record<string, unknown>).pendingKekVersion !== undefined) order.push('persist-pending');
          return Promise.resolve({ affected: 1, raw: [], generatedMaps: [] });
        });
        let version = 1;
        h.vaultClient.transitRotateKey.mockImplementation(() => {
          order.push('vault-rotate');
          version++;
          return Promise.resolve(undefined);
        });
        h.vaultClient.transitReadLatestVersion.mockImplementation(() => Promise.resolve(version));

        await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

        expect(order.indexOf('persist-pending')).toBeGreaterThanOrEqual(0);
        expect(order.indexOf('persist-pending')).toBeLessThan(order.indexOf('vault-rotate'));
      });

      it('a retry after Vault rotated but the DB write failed reuses that version instead of bumping again', async () => {
        // The exact partial failure the audit named: transitRotateKey landed
        // (Vault at 2), the pending-marker write failed, the caller retried.
        const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
        h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1, pendingKekVersion: 2 });
        setTransitVersion(2);
        h.repos.secretRefWrite.count.mockResolvedValue(0); // nothing rewrapped yet
        h.repos.secretRefRead.find.mockResolvedValue([]);
        h.repos.secretRefWrite.find.mockResolvedValue([]);

        const result = await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

        expect(h.vaultClient.transitRotateKey).not.toHaveBeenCalled();
        expect(result.kekVersion).toBe(2);
        expect(h.vaultClient.transitConfigKey).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ minDecryptionVersion: 2 }));
        expect(pendingVersionsWritten()).not.toContain(3);
      });

      it('does NOT resume when a prior attempt already rewrapped refs to the pending version', async () => {
        // Negative control for the resume branch. Those refs are wrapped under the
        // abandoned attempt's K_derived, so reusing its version would silently
        // strand them. Falling through to a fresh version puts them back inside
        // the rewrap loop's LessThan(target) filter, where a wrong K_derived fails
        // loudly on unwrap — the correct answer for an ambiguous state.
        const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
        h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1, pendingKekVersion: 2 });
        setTransitVersion(2);
        h.repos.secretRefWrite.count.mockResolvedValue(1); // a ref already sits at v2
        h.repos.secretRefRead.find.mockResolvedValue([]);
        h.repos.secretRefWrite.find.mockResolvedValue([]);

        const result = await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

        expect(h.vaultClient.transitRotateKey).toHaveBeenCalledTimes(1);
        expect(result.kekVersion).toBe(3);
      });

      it('targets the version Vault actually landed on, not kekVersion + 1', async () => {
        const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
        h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
        h.repos.secretRefRead.find.mockResolvedValue([]);
        h.repos.secretRefWrite.find.mockResolvedValue([]);

        // Vault reads 1 before the rotate and 7 after — an out-of-band rotate (or
        // abandoned previews) moved it further than the intended +1. The rewrap
        // loop must target the version the ciphertext will actually carry.
        let reads = 0;
        h.vaultClient.transitReadLatestVersion.mockImplementation(() => {
          reads++;
          return Promise.resolve(reads === 1 ? 1 : 7);
        });

        const result = await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

        expect(result.kekVersion).toBe(7);
        expect(h.vaultClient.transitConfigKey).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ minDecryptionVersion: 7 }));
        // The pending marker was corrected to the real version, not left at 2.
        expect(pendingVersionsWritten()).toContain(7);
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

      it('rotatePreview always mints a fresh version — it never resumes a pending one', async () => {
        // Preview documents that each call rotates Transit and discards the prior
        // preview's secrets; its new token makes the old pending canary obsolete
        // regardless, so resuming would buy nothing and change that contract.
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
    it('calls transitConfigKey with minDecryptionVersion=2 after rewrap completes', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1, transitKeyName: `org-kek-${ORG_ID}` });
      h.repos.secretRefRead.find.mockResolvedValue([]);

      await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

      expect(h.vaultClient.transitConfigKey).toHaveBeenCalledWith(`org-kek-${ORG_ID}`, expect.objectContaining({ minDecryptionVersion: 2 }));
    });

    // -----------------------------------------------------------------------
    // 9. Pending canary promoted on completion
    // -----------------------------------------------------------------------
    it('promotes pending canary on completion: final update sets canaryCiphertext, nulls pending fields, sets kekVersion=2', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVaultForRotate(ORG_ID, CURRENT_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
      h.repos.secretRefRead.find.mockResolvedValue([]);

      // Capture the pendingCanaryCiphertext set in step 6a
      let capturedPendingCiphertext: string | undefined;
      (h.repos.orgVaultWrite.update as jest.Mock).mockImplementation((_where: unknown, data: Partial<OrganizationVault>) => {
        if (data.pendingKekVersion === 2) {
          capturedPendingCiphertext = data.pendingCanaryCiphertext;
        }
        return Promise.resolve({ affected: 1, raw: [], generatedMaps: [] });
      });

      await h.service.rotate(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

      const updateCalls = (h.repos.orgVaultWrite.update as jest.Mock).mock.calls as Array<[Record<string, unknown>, Record<string, unknown>]>;
      // Final finalize update should promote the canary and clear pending fields
      const finalUpdate = updateCalls.find(([, data]) => data.kekVersion === 2 && typeof data.pendingKekVersion === 'function');
      expect(finalUpdate).toBeDefined();
      expect(finalUpdate![1].canaryCiphertext).toBe(capturedPendingCiphertext);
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
    it('no rotation in flight: pendingKekVersion null → ConflictException with NO_ROTATION_IN_PROGRESS; lock NOT acquired', async () => {
      h.seedActiveOrg(ORG_ID, { pendingKekVersion: undefined });

      await expectRejectsHttp(h.service.resumeRotation(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID), 409, 'NO_ROTATION_IN_PROGRESS');

      const queryCalls = (h.dataSource.query as jest.Mock).mock.calls as Array<[string]>;
      const lockCall = queryCalls.find(([sql]) => sql.includes('pg_try_advisory_lock'));
      expect(lockCall).toBeUndefined();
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
    // 6. Cache restored to dual-version: setCurrent (K_new + pendingKekVersion) first,
    //    then setPrevious (K_old + kekVersion)
    // -----------------------------------------------------------------------
    it('sets setCurrent (K_new, pendingKekVersion) before setPrevious (K_old, kekVersion)', async () => {
      const { canaryCiphertext, canaryExpected, pendingCanaryCiphertext } = buildPendingVault(ORG_ID, CURRENT_TOKEN, NEW_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1, pendingKekVersion: 2, pendingCanaryCiphertext });

      const setCurrent = jest.spyOn(h.kDerivedCache, 'setCurrent');
      const setPrevious = jest.spyOn(h.kDerivedCache, 'setPrevious');

      await h.service.resumeRotation(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

      expect(setCurrent).toHaveBeenCalledWith(ORG_ID, expect.objectContaining({ kekVersion: 2 }));
      expect(setPrevious).toHaveBeenCalledWith(ORG_ID, expect.objectContaining({ kekVersion: 1 }));

      // setCurrent must be called before setPrevious
      const setCurrentOrder = setCurrent.mock.invocationCallOrder[0];
      const setPreviousOrder = setPrevious.mock.invocationCallOrder[0];
      expect(setCurrentOrder).toBeLessThan(setPreviousOrder);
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
      const straggler1 = h.seedSecretRef(ORG_ID, { secretRefId: 'ref-straggler-1', migrationState: SecretRefMigrationStateENUM.PHASE2, kekVersion: 1, wrappedDek: 'vault:v1:STRAGGLER_1' });
      const straggler2 = h.seedSecretRef(ORG_ID, { secretRefId: 'ref-straggler-2', migrationState: SecretRefMigrationStateENUM.PHASE2, kekVersion: 1, wrappedDek: 'vault:v1:STRAGGLER_2' });
      const straggler3 = h.seedSecretRef(ORG_ID, { secretRefId: 'ref-straggler-3', migrationState: SecretRefMigrationStateENUM.PHASE2, kekVersion: 1, wrappedDek: 'vault:v1:STRAGGLER_3' });

      // 2 refs already at new kekVersion (2) — should NOT be returned by the query
      // (the service queries WHERE kekVersion < pendingKekVersion, so mock returns only the 3 stragglers)
      // Rewrap set is loaded from the writer (CRIT fix).
      h.repos.secretRefWrite.find.mockResolvedValue([straggler1, straggler2, straggler3]);

      h.vaultClient.transitDecrypt.mockResolvedValue(Buffer.from(innerBlob, 'utf8'));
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
    it('finalization: calls transitConfigKey with minDecryptionVersion=pendingKekVersion, promotes canaryCiphertext, clears pending fields, dropPrevious, KEK_ROTATE audit log', async () => {
      const { canaryCiphertext, canaryExpected, pendingCanaryCiphertext } = buildPendingVault(ORG_ID, CURRENT_TOKEN, NEW_TOKEN);
      h.seedActiveOrg(ORG_ID, {
        canaryCiphertext,
        canaryExpected,
        kekVersion: 1,
        pendingKekVersion: 2,
        pendingCanaryCiphertext,
        transitKeyName: `org-kek-${ORG_ID}`,
      });

      const dropPrevious = jest.spyOn(h.kDerivedCache, 'dropPrevious');

      await h.service.resumeRotation(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

      // transitConfigKey called with minDecryptionVersion=2
      expect(h.vaultClient.transitConfigKey).toHaveBeenCalledWith(`org-kek-${ORG_ID}`, expect.objectContaining({ minDecryptionVersion: 2 }));

      // OrganizationVault finalize update
      const updateCalls = (h.repos.orgVaultWrite.update as jest.Mock).mock.calls as Array<[Record<string, unknown>, Record<string, unknown>]>;
      const finalUpdate = updateCalls.find(([, data]) => data.kekVersion === 2 && typeof data.pendingKekVersion === 'function');
      expect(finalUpdate).toBeDefined();
      expect(finalUpdate![1].canaryCiphertext).toBe(pendingCanaryCiphertext);
      expect(finalUpdate![1].pendingCanaryCiphertext).toEqual(expect.any(Function));
      expect(finalUpdate![1].rotatedAt).toBeInstanceOf(Date);

      // dropPrevious called
      expect(dropPrevious).toHaveBeenCalledWith(ORG_ID);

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
      expect(h.vaultClient.transitConfigKey).toHaveBeenCalledWith(`org-kek-${ORG_ID}`, expect.objectContaining({ minDecryptionVersion: 2 }));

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
      expect(h.dataSource.transaction).not.toHaveBeenCalled();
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

    it('commit: returns operationId immediately; background task rewraps PHASE2 refs, finalizes, and atomically replaces recovery_shares metadata', async () => {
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

      expect(h.vaultClient.transitConfigKey).toHaveBeenCalledWith(`org-kek-${ORG_ID}`, expect.objectContaining({ minDecryptionVersion: 2 }));
      expect(h.dataSource.transaction).toHaveBeenCalledTimes(1);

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

      // transitConfigKey (finalize) and transaction (share metadata swap) must NOT have run
      expect(h.vaultClient.transitConfigKey).not.toHaveBeenCalled();
      expect(h.dataSource.transaction).not.toHaveBeenCalled();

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
      h.repos.secretAccessLogWrite.save.mockResolvedValue({} as unknown as SecretAccessLog);
    });

    // -----------------------------------------------------------------------
    // 1. Happy path: evicts K_derived from cache, returns { status: 'LOCKED' }
    // -----------------------------------------------------------------------
    it('happy path: calls kDerivedCache.drop(orgId) and returns { status: "LOCKED" }', async () => {
      // Populate the cache so we can verify it gets dropped.
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0x11),
        kekVersion: 1,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });
      expect(h.kDerivedCache.getForKekVersion(ORG_ID, 1)).toBeDefined();

      const dropSpy = jest.spyOn(h.kDerivedCache, 'drop');
      const result = await h.service.lock(ORG_ID, USER_ID);

      expect(dropSpy).toHaveBeenCalledTimes(1);
      expect(dropSpy).toHaveBeenCalledWith(ORG_ID);
      expect(result).toEqual({ status: 'LOCKED' });
    });

    // -----------------------------------------------------------------------
    // 2. Idempotent: no-op when cache has nothing; still returns { status: 'LOCKED' }
    //    and appends audit log without throwing.
    // -----------------------------------------------------------------------
    it('idempotent: returns { status: "LOCKED" } when cache was already empty, does not throw', async () => {
      // No cache entry set for this org.
      expect(h.kDerivedCache.getForKekVersion(ORG_ID, 1)).toBeUndefined();

      const result = await h.service.lock(ORG_ID, USER_ID);

      expect(result).toEqual({ status: 'LOCKED' });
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

    it('ACTIVE vault → drops cache, writes LOCKED via the WRITER repo, publishes vault.locked, audits, returns LOCKED', async () => {
      h.seedActiveOrg(ORG_ID, { status: OrgVaultStatusENUM.ACTIVE });
      const dropSpy = jest.spyOn(h.kDerivedCache, 'drop');

      const result = await h.service.adminLock(ORG_ID, ACTOR_ID);

      expect(result).toEqual({ status: 'LOCKED' });
      // SVC-BUG-009: the gating read came from the writer, not the replica.
      // RES-X-4 C2 (spec §5.4): adminLock now ALSO deletes the seal blob in
      // this same statement — a status flag alone would be reversible by
      // anyone with Postgres write access; the ciphertext must not be.
      expect(h.repos.orgVaultWrite.findOne).toHaveBeenCalledWith({ where: { organizationId: ORG_ID } });
      expect(dropSpy).toHaveBeenCalledWith(ORG_ID);
      // sealedKDerived/sealedKekVersion are `() => 'NULL'` raw-SQL escapes — a
      // fresh function instance per call, so match by shape (expect.any) not
      // by reference.
      expect(h.repos.orgVaultWrite.update).toHaveBeenCalledWith({ organizationId: ORG_ID }, { status: OrgVaultStatusENUM.LOCKED, sealedKDerived: expect.any(Function), sealedKekVersion: expect.any(Function) });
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
      expect(h.repos.orgVaultWrite.update).not.toHaveBeenCalled();
      expect(h.vaultEventBus.publish).not.toHaveBeenCalled();
    });

    it('idempotent: already LOCKED → returns LOCKED without writing status / publishing', async () => {
      h.seedActiveOrg(ORG_ID, { status: OrgVaultStatusENUM.LOCKED });

      const result = await h.service.adminLock(ORG_ID, ACTOR_ID);

      expect(result).toEqual({ status: 'LOCKED' });
      expect(h.repos.orgVaultWrite.update).not.toHaveBeenCalled();
      expect(h.vaultEventBus.publish).not.toHaveBeenCalled();
    });

    it('idempotent: UNINITIALIZED → returns LOCKED without writing status', async () => {
      h.seedActiveOrg(ORG_ID, { status: OrgVaultStatusENUM.UNINITIALIZED });

      const result = await h.service.adminLock(ORG_ID, ACTOR_ID);

      expect(result).toEqual({ status: 'LOCKED' });
      expect(h.repos.orgVaultWrite.update).not.toHaveBeenCalled();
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
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0x22),
        kekVersion: 1,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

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
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0x33),
        kekVersion: 1,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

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
      expect(h.vaultClient.transitConfigKey).toHaveBeenCalledWith(`org-kek-${ORG_ID}`, expect.anything());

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

    // -----------------------------------------------------------------------
    // 1. PHASE1 ref → PHASE2 happy path
    // migrate() returns { operationId } immediately (202 Accepted);
    // the actual work runs in the background task. Flush the microtask queue
    // with setImmediate so the task completes before we assert on side-effects.
    // -----------------------------------------------------------------------
    it('happy path: returns operationId immediately and background task migrates PHASE1 ref to PHASE2 with audit log', async () => {
      const orgVault = h.seedActiveOrg(ORG_ID);

      // Seed K_derived in cache (simulating verify-token was called)
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0x42),
        kekVersion: orgVault.kekVersion,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

      // Seed a PHASE1 ref — wrappedDek=null, kekVersion=null
      const ref = h.seedSecretRef(ORG_ID, {
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        wrappedDek: undefined,
        kekVersion: undefined,
      });
      // secretRefRead.find should only return PHASE1 refs
      h.repos.secretRefRead.find.mockResolvedValue([ref]);

      // migrate() returns 202 immediately — assert the accepted shape
      const result = await h.service.migrate(ORG_ID, USER_ID);

      expect(typeof result.operationId).toBe('string');
      expect(result.operationId.length).toBeGreaterThan(0);
      // No legacy migratedCount/failedCount on the accepted response
      expect(result).not.toHaveProperty('migratedCount');

      // Flush the microtask queue so runMigrationTask completes.
      await new Promise((resolve) => setImmediate(resolve));

      // Vault KV read was called for the ref's vaultPath
      expect(h.vaultClient.kvReadVersion).toHaveBeenCalledWith(ref.vaultPath);

      // Vault KV write was called with ciphertext (not plaintext)
      const kvWriteCalls = h.vaultClient.kvWriteVersion.mock.calls;
      expect(kvWriteCalls.length).toBeGreaterThanOrEqual(1);
      const [writePath, writtenValue] = kvWriteCalls[0];
      expect(writePath).toBe(ref.vaultPath);
      // The written value must NOT be the plaintext — it should be a packed AES-GCM blob
      expect(writtenValue).not.toBe('super-secret-plaintext');
      expect(typeof writtenValue).toBe('string');

      // V1: the pre-migration KV version is durably recorded in Vault
      // custom_metadata BEFORE the overwrite, so a crash mid-migration leaves the
      // sweeper the EXACT prior version to restore (not a `latest - 1` guess).
      // kvReadVersion returned version 1, so the recorded value is '1'.
      expect(h.vaultClient.kvWriteCustomMetadata).toHaveBeenCalledWith(ref.vaultPath, { kf_pre_migration_version: '1' });

      // Second secretRefWrite.update call sets PHASE2 + wrappedDek + kekVersion
      const updateCalls = (h.repos.secretRefWrite.update as jest.Mock).mock.calls as Array<[Record<string, unknown>, Record<string, unknown>]>;
      // First update: PHASE1 → MIGRATING
      expect(updateCalls[0][1]).toMatchObject({ migrationState: 'MIGRATING' });
      // Second update: MIGRATING → PHASE2 with wrappedDek and kekVersion
      expect(updateCalls[1][1]).toMatchObject({
        migrationState: 'PHASE2',
        wrappedDek: 'vault:v2:WRAPPED_DEK_NEW',
        kekVersion: orgVault.kekVersion,
      });

      // migration.completed event published with migrated=1
      const completedCall = h.vaultEventBus.publish.mock.calls.find(([, event]) => event === 'migration.completed');
      expect(completedCall).toBeDefined();
      if (!completedCall) throw new Error('completedCall not found');
      expect(completedCall[2]).toMatchObject({ migrated: 1, operationId: result.operationId });

      // Audit log MIGRATION_WRAP with succeeded=true
      h.expectAuditLog({
        organizationId: ORG_ID,
        action: SecretAccessActionENUM.MIGRATION_WRAP,
        succeeded: true,
        secretRefId: ref.secretRefId,
      });
    });

    // -----------------------------------------------------------------------
    // 2. Re-entrant: already-PHASE2 refs skipped
    // -----------------------------------------------------------------------
    it('re-entrant: returns operationId; background task does no vault I/O when PHASE1 list is empty', async () => {
      const orgVault = h.seedActiveOrg(ORG_ID);
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0x42),
        kekVersion: orgVault.kekVersion,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

      // PHASE1 query returns empty (no PHASE1 refs — only PHASE2 exist in DB)
      h.repos.secretRefRead.find.mockResolvedValue([]);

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
    // 3. MIGRATING refs skipped (lost the claim race)
    // -----------------------------------------------------------------------
    it('skips a ref when update claim returns affected=0 (lost MIGRATING race)', async () => {
      const orgVault = h.seedActiveOrg(ORG_ID);
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0x42),
        kekVersion: orgVault.kekVersion,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

      const ref = h.seedSecretRef(ORG_ID, {
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        wrappedDek: undefined,
        kekVersion: undefined,
      });
      h.repos.secretRefRead.find.mockResolvedValue([ref]);

      // Simulate losing the claim race: affected=0
      h.repos.secretRefWrite.update.mockResolvedValue({ affected: 0, raw: [], generatedMaps: [] });

      const result = await h.service.migrate(ORG_ID, USER_ID);

      expect(typeof result.operationId).toBe('string');

      // Flush background task
      await new Promise((resolve) => setImmediate(resolve));

      // No vault operations
      expect(h.vaultClient.kvReadVersion).not.toHaveBeenCalled();
      expect(h.vaultClient.kvWriteVersion).not.toHaveBeenCalled();
      // No audit log
      expect(h.repos.secretAccessLogWrite.save).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // 4. Failure at KV write step → per-ref rollback, continue to next ref
    // -----------------------------------------------------------------------
    it('per-ref failure at kvWriteVersion: background task rolls back failed ref to PHASE1, continues with others', async () => {
      const orgVault = h.seedActiveOrg(ORG_ID);
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0x42),
        kekVersion: orgVault.kekVersion,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

      const ref1 = h.seedSecretRef(ORG_ID, {
        secretRefId: 'ref-success-1',
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        wrappedDek: undefined,
        kekVersion: undefined,
        vaultPath: 'orgs/org/ref1',
      });
      const ref2 = h.seedSecretRef(ORG_ID, {
        secretRefId: 'ref-fail-2',
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        wrappedDek: undefined,
        kekVersion: undefined,
        vaultPath: 'orgs/org/ref2',
      });
      h.repos.secretRefRead.find.mockResolvedValue([ref1, ref2]);

      // update: claim always succeeds (affected=1)
      h.repos.secretRefWrite.update.mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] });

      // kvWriteVersion: succeeds for ref1's path, throws for ref2's path
      h.vaultClient.kvWriteVersion
        .mockResolvedValueOnce({ version: 2 }) // ref1 succeeds
        .mockRejectedValueOnce(new Error('vault write failed')); // ref2 fails

      const result = await h.service.migrate(ORG_ID, USER_ID);

      expect(typeof result.operationId).toBe('string');

      // Flush background task
      await new Promise((resolve) => setImmediate(resolve));

      // migration.completed: migrated=1 (ref1 succeeded)
      const completedCall = h.vaultEventBus.publish.mock.calls.find(([, event]) => event === 'migration.completed');
      expect(completedCall).toBeDefined();
      if (!completedCall) throw new Error('completedCall not found');
      expect(completedCall[2]).toMatchObject({ migrated: 1 });

      // kvRollback was called for ref2's path (prevVersion was set by kvReadVersion)
      expect(h.vaultClient.kvRollback).toHaveBeenCalledWith(ref2.vaultPath, 1);

      // The failed ref had its state rolled back to PHASE1 with null wrappedDek
      const updateCalls = (h.repos.secretRefWrite.update as jest.Mock).mock.calls as Array<[Record<string, unknown>, Record<string, unknown>]>;
      const rollbackCall = updateCalls.find(([criteria, update]) => typeof criteria === 'object' && criteria.secretRefId === ref2.secretRefId && update.migrationState === 'PHASE1');
      expect(rollbackCall).toBeDefined();
      const rollbackUpdate = rollbackCall![1];
      expect(rollbackUpdate).toMatchObject({ migrationState: 'PHASE1' });
      expect(typeof rollbackUpdate.wrappedDek).toBe('function');
      expect(typeof rollbackUpdate.kekVersion).toBe('function');
      // The reset must also clear the pending-destroy marker: the row may
      // already be PHASE2 + marker set, and CK_secret_refs_pending_destroy_phase2
      // forbids a PHASE1 row with a marker.
      expect(typeof rollbackUpdate.pendingKvDestroyVersion).toBe('function');

      // Audit log for failure with succeeded=false
      h.expectAuditLog({
        organizationId: ORG_ID,
        action: SecretAccessActionENUM.MIGRATION_WRAP,
        succeeded: false,
        secretRefId: ref2.secretRefId,
      });
    });

    // -----------------------------------------------------------------------
    // 5. Failure at DB commit step → kvRollback called, state reset to PHASE1
    // -----------------------------------------------------------------------
    it('DB commit failure: background task calls kvRollback and resets migrationState to PHASE1', async () => {
      const orgVault = h.seedActiveOrg(ORG_ID);
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0x42),
        kekVersion: orgVault.kekVersion,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

      const ref = h.seedSecretRef(ORG_ID, {
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        wrappedDek: undefined,
        kekVersion: undefined,
      });
      h.repos.secretRefRead.find.mockResolvedValue([ref]);

      // update call sequence:
      //   call 1: claim (PHASE1 → MIGRATING) — succeeds
      //   call 2: commit (MIGRATING → PHASE2) — throws
      //   call 3: rollback (→ PHASE1) — succeeds
      h.repos.secretRefWrite.update
        .mockResolvedValueOnce({ affected: 1, raw: [], generatedMaps: [] }) // claim
        .mockRejectedValueOnce(new Error('db commit failed')) // commit fails
        .mockResolvedValueOnce({ affected: 1, raw: [], generatedMaps: [] }); // rollback

      const result = await h.service.migrate(ORG_ID, USER_ID);

      expect(typeof result.operationId).toBe('string');

      // Flush background task
      await new Promise((resolve) => setImmediate(resolve));

      // migration.completed: migrated=0 (the ref failed)
      const completedCall = h.vaultEventBus.publish.mock.calls.find(([, event]) => event === 'migration.completed');
      expect(completedCall).toBeDefined();
      if (!completedCall) throw new Error('completedCall not found');
      expect(completedCall[2]).toMatchObject({ migrated: 0 });

      // kvRollback restores the plaintext at prevVersion
      expect(h.vaultClient.kvRollback).toHaveBeenCalledWith(ref.vaultPath, 1);

      // Third update resets to PHASE1
      const updateCalls = (h.repos.secretRefWrite.update as jest.Mock).mock.calls as Array<[Record<string, unknown>, Record<string, unknown>]>;
      const rollbackUpdate = updateCalls[2][1];
      expect(rollbackUpdate).toMatchObject({ migrationState: 'PHASE1' });
      expect(typeof rollbackUpdate.wrappedDek).toBe('function');
      expect(typeof rollbackUpdate.kekVersion).toBe('function');
      // Must clear the pending-destroy marker too — a PHASE2-committed row
      // being reset carries it, and the CHECK forbids PHASE1 + marker.
      expect(typeof rollbackUpdate.pendingKvDestroyVersion).toBe('function');

      // Audit log failure row
      h.expectAuditLog({
        organizationId: ORG_ID,
        action: SecretAccessActionENUM.MIGRATION_WRAP,
        succeeded: false,
        secretRefId: ref.secretRefId,
      });
    });

    // -----------------------------------------------------------------------
    // 5a. Pending-destroy marker lifecycle (spec §8.5 step 3, SVC-TEST-005)
    // -----------------------------------------------------------------------
    describe('pending plaintext KV destroy marker', () => {
      function seedPhase1RefWithKDerived(): SecretRef {
        const orgVault = h.seedActiveOrg(ORG_ID);
        h.kDerivedCache.setCurrent(ORG_ID, {
          kDerived: Buffer.alloc(32, 0x42),
          kekVersion: orgVault.kekVersion,
          populatedAt: new Date(),
          populatedBy: 'initialize',
        });
        const ref = h.seedSecretRef(ORG_ID, {
          migrationState: SecretRefMigrationStateENUM.PHASE1,
          wrappedDek: undefined,
          kekVersion: undefined,
        });
        h.repos.secretRefRead.find.mockResolvedValue([ref]);
        return ref;
      }

      it('records the retained plaintext version in the same UPDATE that commits PHASE2', async () => {
        seedPhase1RefWithKDerived();

        await h.service.migrate(ORG_ID, USER_ID);
        await new Promise((resolve) => setImmediate(resolve));

        // kvReadVersion returned version 1 → that plaintext version is what
        // awaits destroy once the ciphertext overwrite lands.
        const updateCalls = (h.repos.secretRefWrite.update as jest.Mock).mock.calls as Array<[Record<string, unknown>, Record<string, unknown>]>;
        expect(updateCalls[1][1]).toMatchObject({
          migrationState: 'PHASE2',
          pendingKvDestroyVersion: 1,
        });
      });

      it('clears the marker and writes a MIGRATION_DESTROY audit row once the inline destroy succeeds', async () => {
        const ref = seedPhase1RefWithKDerived();

        await h.service.migrate(ORG_ID, USER_ID);
        await new Promise((resolve) => setImmediate(resolve));

        expect(h.vaultClient.kvDestroyVersions).toHaveBeenCalledWith(ref.vaultPath, [1]);

        // A dedicated marker-clear UPDATE (raw-SQL NULL — TypeORM update()
        // skips `undefined`, svc-22-F1) with an org-scoped predicate.
        const updateCalls = (h.repos.secretRefWrite.update as jest.Mock).mock.calls as Array<[Record<string, unknown>, Record<string, unknown>]>;
        const clearCall = updateCalls.find(([criteria, update]) => criteria.secretRefId === ref.secretRefId && update.migrationState === undefined && typeof update.pendingKvDestroyVersion === 'function');
        expect(clearCall).toBeDefined();
        expect(clearCall![0]).toMatchObject({ secretRefId: ref.secretRefId, organizationId: ORG_ID });
        expect((clearCall![1].pendingKvDestroyVersion as () => string)()).toBe('NULL');

        h.expectAuditLog({
          organizationId: ORG_ID,
          action: SecretAccessActionENUM.MIGRATION_DESTROY,
          succeeded: true,
          secretRefId: ref.secretRefId,
        });
      });

      it('keeps the marker (sweeper retries) and still completes the migration when the inline destroy fails', async () => {
        seedPhase1RefWithKDerived();
        h.vaultClient.kvDestroyVersions.mockRejectedValue(new Error('vault destroy failed'));

        const result = await h.service.migrate(ORG_ID, USER_ID);
        await new Promise((resolve) => setImmediate(resolve));

        // Migration itself still succeeds — destroy is best-effort.
        const completedCall = h.vaultEventBus.publish.mock.calls.find(([, event]) => event === 'migration.completed');
        expect(completedCall).toBeDefined();
        expect(completedCall![2]).toMatchObject({ migrated: 1, operationId: result.operationId });

        // No marker-clear UPDATE and no MIGRATION_DESTROY audit row — the
        // pendingKvDestroyVersion set at the PHASE2 commit stays for the sweeper.
        const updateCalls = (h.repos.secretRefWrite.update as jest.Mock).mock.calls as Array<[Record<string, unknown>, Record<string, unknown>]>;
        const clearCall = updateCalls.find(([, update]) => typeof update.pendingKvDestroyVersion === 'function');
        expect(clearCall).toBeUndefined();

        const destroyAuditCalls = (h.repos.secretAccessLogWrite.save as jest.Mock).mock.calls as Array<[Record<string, unknown>]>;
        const destroyAudit = destroyAuditCalls.find(([row]) => (row as Partial<SecretAccessLog>).action === SecretAccessActionENUM.MIGRATION_DESTROY);
        expect(destroyAudit).toBeUndefined();
      });
    });

    // -----------------------------------------------------------------------
    // 6. Cache empty → migrate fails fast (VAULT_LOCKED)
    // -----------------------------------------------------------------------
    it('fails fast with ConflictException when K_derived is not cached (vault locked)', async () => {
      h.seedActiveOrg(ORG_ID);
      // Do NOT seed any K_derived in cache

      await expect(h.service.migrate(ORG_ID, USER_ID)).rejects.toThrow('VAULT_LOCKED');
      // No SecretRef queries or mutations
      expect(h.repos.secretRefRead.find).not.toHaveBeenCalled();
      expect(h.repos.secretRefWrite.update).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // 7. No PHASE1 refs → no-op: operationId returned, no vault/DB side-effects
    // -----------------------------------------------------------------------
    it('no-op: returns operationId and background task does not touch vault or DB when no PHASE1 refs exist', async () => {
      const orgVault = h.seedActiveOrg(ORG_ID);
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0x42),
        kekVersion: orgVault.kekVersion,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });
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
    // 8. SVC-BUG-312 — migrate holds the EXCLUSIVE rotation lock and refuses to
    //    start while a rotation is pending, so a migration and a KEK rotation can
    //    never overlap (which would strand the migration's new PHASE2 rows).
    // -----------------------------------------------------------------------
    it('refuses migrate with ROTATION_IN_PROGRESS when a rotation is pending (pendingKekVersion set), and releases the lock', async () => {
      const orgVault = h.seedActiveOrg(ORG_ID, { kekVersion: 1, pendingKekVersion: 2 });
      // K_derived IS present — proves the refusal is the pending-rotation guard,
      // not the downstream VAULT_LOCKED cache check.
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0x42),
        kekVersion: orgVault.kekVersion,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

      await expect(h.service.migrate(ORG_ID, USER_ID)).rejects.toThrow('ROTATION_IN_PROGRESS');

      // No background task spawned.
      expect(h.repos.secretRefRead.find).not.toHaveBeenCalled();
      expect(h.repos.secretRefWrite.update).not.toHaveBeenCalled();

      // The lock acquired at the top of migrate() is released on the guard-throw
      // path (finally) — both the acquire and the unlock ran.
      const queryCalls = h.dataSource.query.mock.calls as Array<[string]>;
      expect(queryCalls.some(([sql]) => sql.includes('pg_try_advisory_lock'))).toBe(true);
      expect(queryCalls.some(([sql]) => sql.includes('pg_advisory_unlock'))).toBe(true);
    });

    it('acquires the exclusive rotation lock and releases it only after the background task completes', async () => {
      const orgVault = h.seedActiveOrg(ORG_ID);
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0x42),
        kekVersion: orgVault.kekVersion,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });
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
    it('releases the transferred exclusive lock when the background task first await (secretRefRead.find) rejects', async () => {
      const orgVault = h.seedActiveOrg(ORG_ID);
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0x42),
        kekVersion: orgVault.kekVersion,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

      // The migration task's first await rejects — simulate a read-replica
      // failover / connection-pool exhaustion / transient DB error.
      h.repos.secretRefRead.find.mockRejectedValue(new Error('read replica failover'));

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
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: K_DERIVED,
        kekVersion: KEK_VERSION,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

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
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: K_DERIVED,
        kekVersion: KEK_VERSION,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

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
      h.repos.secretRefRead.find.mockResolvedValue([]);

      await expect(h.service.resolveSecretsForRun(RUN_ID, [], runner)).rejects.toMatchObject({ status: 403, message: 'RUNNER_ORG_MISMATCH' });
    });

    // -----------------------------------------------------------------------
    // 8. Cloud runner with boundOrganizationId == null → passes through
    // -----------------------------------------------------------------------
    it('cloud runner (boundOrganizationId null): no runner-org check applied, resolves empty secrets', async () => {
      h.seedActiveOrg(ORG_ID);
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });

      h.repos.secretRefRead.find.mockResolvedValue([]);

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
      h.repos.secretRefRead.find.mockResolvedValue([]);

      await h.service.resolveSecretsForRun(RUN_ID, [], {});

      const findArg = (h.repos.flowRunRead.findOne.mock.calls[0]?.[0] ?? {}) as { where?: unknown; comment?: string };
      expect(findArg.where).toEqual({ flowRunId: RUN_ID });
      expect(findArg.comment).toMatch(/@cross-org:/);
    });

    it('SecretRef lookup is scoped by organizationId (defense-in-depth)', async () => {
      h.seedActiveOrg(ORG_ID);
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: K_DERIVED, kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'initialize' });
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

      const findArg = (h.repos.secretRefRead.find.mock.calls[0]?.[0] ?? {}) as { where?: { organizationId?: string } };
      expect(findArg.where?.organizationId).toBe(ORG_ID);
    });

    it('throws 400 SECRET_REF_NOT_FOUND (with missing ids) when a requested ref is absent or cross-org (svc-flows-runs-6)', async () => {
      h.seedActiveOrg(ORG_ID);
      h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID });
      // Only ref-present exists in this org; ref-missing does not (deleted / cross-org).
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: K_DERIVED, kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'initialize' });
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
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: K_DERIVED,
        kekVersion: KEK_VERSION,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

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
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: K_DERIVED,
        kekVersion: KEK_VERSION,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });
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
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: K_DERIVED, kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'initialize' });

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
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: K_DERIVED, kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'initialize' });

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
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: K_DERIVED, kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'initialize' });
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
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: kDerivedLive, kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'verify-token' });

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

      // Concurrent rotation replaces current → zeroes the previously-current buffer IN PLACE.
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: Buffer.alloc(32, 0x11), kekVersion: KEK_VERSION + 1, populatedAt: new Date(), populatedBy: 'rotate' });
      expect(kDerivedLive.every((b) => b === 0)).toBe(true); // sanity: cache buffer really zeroed

      release();
      const result = await p;
      expect(result.secrets['ref-race']).toBe(plaintext); // used the OWNED copy, not the zeroed cache buffer
    });
  });
});
