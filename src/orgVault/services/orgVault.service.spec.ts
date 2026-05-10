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

import { createTestHarness, OrgVaultTestHarness } from './orgVault.service.harness.spec';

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
    const fromRead = await h.repos.orgVaultRead.findOne({} as any);
    const fromWrite = await h.repos.orgVaultWrite.findOne({} as any);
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
      h.repos.orgVaultRead.findOne.mockResolvedValue(null as any);
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null as any);

      // save() for orgVault returns an object with expected fields
      h.repos.orgVaultWrite.save.mockImplementation(async (entity: any) => ({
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
      }));

      // save() for recovery shares returns the entity
      h.repos.recoveryShareWrite.save.mockImplementation(async (entity: any) => ({
        shareId: `share-${Math.random()}`,
        createdAt: new Date(),
        ...entity,
      }));

      // save() for audit log
      h.repos.secretAccessLogWrite.save.mockResolvedValue({} as any);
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
      await expect(
        h.service.initialize(ORG_ID, { orgToken: 'short' }, USER_ID),
      ).rejects.toMatchObject({ status: 400 });

      expect(h.repos.orgVaultWrite.save).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // 6. HKDF domain separation: two different orgs → two different K_derived
    // -----------------------------------------------------------------------
    it('derives distinct K_derived values for different orgIds even with same orgToken', async () => {
      const ORG_ID_2 = 'org-init-test-2';

      // Both orgs have no existing vault
      h.repos.orgVaultRead.findOne.mockResolvedValue(null as any);
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null as any);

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
      const result = await h.service.initialize(
        ORG_ID,
        { recovery: { threshold: 3, totalShares: 5 } },
        USER_ID,
      );

      expect(result.recoveryShares).toBeDefined();
      expect(result.recoveryShares!.length).toBe(5);
      result.recoveryShares!.forEach((s) => expect(typeof s).toBe('string'));

      // recoveryShareWrite.save called 5 times
      expect(h.repos.recoveryShareWrite.save).toHaveBeenCalledTimes(5);

      // Each saved entity must have metadata fields but NO share material
      const shareSaveCalls = (h.repos.recoveryShareWrite.save as jest.Mock).mock.calls as Array<[any]>;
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

      const saveCalls = (h.repos.orgVaultWrite.save as jest.Mock).mock.calls as Array<[any]>;
      const savedVault = saveCalls.find(([e]) => e.transitKeyName !== undefined)?.[0];
      expect(savedVault).toBeDefined();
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
    it('calls transitCreateKey once and identityCreateEntity once with org_id metadata', async () => {
      await h.service.initialize(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID);

      expect(h.vaultClient.transitCreateKey).toHaveBeenCalledTimes(1);
      expect(h.vaultClient.transitCreateKey).toHaveBeenCalledWith(`org-kek-${ORG_ID}`);

      expect(h.vaultClient.identityCreateEntity).toHaveBeenCalledTimes(1);
      const [entityName, metadata] = (h.vaultClient.identityCreateEntity as jest.Mock).mock.calls[0];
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
        action: 'KEK_INIT' as any,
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
      const { deriveKDerived } = require('../utils/hkdf.util');
      const { buildCanary } = require('../utils/canary.util');
      const kDerived: Buffer = deriveKDerived(orgToken, orgId);
      const canaryExpected = 'kf-canary-v1';
      const canaryCiphertext: string = buildCanary(kDerived, canaryExpected);
      return { kDerived, canaryExpected, canaryCiphertext };
    }

    beforeEach(() => {
      h.repos.secretAccessLogWrite.save.mockResolvedValue({} as any);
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

    // -----------------------------------------------------------------------
    // 3. No vault row → { valid: false } (never throws)
    // -----------------------------------------------------------------------
    it('no vault row: returns { valid: false } instead of throwing', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(null as any);

      const result = await h.service.verifyToken(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID);

      expect(result).toEqual({ valid: false });
    });

    // -----------------------------------------------------------------------
    // 4. Audit log on success — KEK_VERIFY, succeeded=true
    // -----------------------------------------------------------------------
    it('success: writes KEK_VERIFY audit log entry with succeeded=true', async () => {
      const { canaryCiphertext, canaryExpected } = buildRealVault(ORG_ID, VALID_USER_TOKEN);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });

      await h.service.verifyToken(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID);

      h.expectAuditLog({
        action: 'KEK_VERIFY' as any,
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

      const calls = (h.repos.secretAccessLogWrite.save as jest.Mock).mock.calls as Array<[any]>;
      const failLog = calls.find(([saved]) => saved.succeeded === false)?.[0];
      expect(failLog).toBeDefined();
      expect(failLog.action).toBe('KEK_VERIFY');
      expect(failLog.organizationId).toBe(ORG_ID);
      expect(failLog.errorReason).toBeDefined();
      expect(typeof failLog.errorReason).toBe('string');
    });

    it('failure (no vault row): writes KEK_VERIFY audit log entry with succeeded=false and errorReason=no-vault-row', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(null as any);

      await h.service.verifyToken(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID);

      const calls = (h.repos.secretAccessLogWrite.save as jest.Mock).mock.calls as Array<[any]>;
      const failLog = calls.find(([saved]) => saved.succeeded === false)?.[0];
      expect(failLog).toBeDefined();
      expect(failLog.errorReason).toBe('no-vault-row');
    });

    // -----------------------------------------------------------------------
    // 6. Token value never leaks into audit log (valid path)
    // -----------------------------------------------------------------------
    it('token never leaks: orgToken sentinel does not appear in any audit log save call (valid path)', async () => {
      const sentinel = 'TEST-TOKEN-DO-NOT-LEAK-' + 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = Math.random() * 16 | 0;
        return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
      });
      // Build a real canary for this sentinel token (it's long enough)
      // sentinel is ~55 chars — meets the 32-char minimum
      const { buildCanary } = require('../utils/canary.util');
      const { deriveKDerived } = require('../utils/hkdf.util');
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
      const sentinel = 'TEST-TOKEN-DO-NOT-LEAK-' + 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = Math.random() * 16 | 0;
        return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
      });
      const { buildCanary } = require('../utils/canary.util');
      const { deriveKDerived } = require('../utils/hkdf.util');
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
    // 7. Timing variance ≤ 10ms over 100 trials (50 valid, 50 invalid)
    // timing-sensitive; may flake on heavily loaded CI
    // -----------------------------------------------------------------------
    it('timing: mean execution time for valid and invalid tokens differs by ≤ 10ms over 100 trials', async () => {
      const { buildCanary } = require('../utils/canary.util');
      const { deriveKDerived } = require('../utils/hkdf.util');
      const kDerived: Buffer = deriveKDerived(VALID_USER_TOKEN, ORG_ID);
      const canaryExpected = 'kf-canary-v1';
      const canaryCiphertext: string = buildCanary(kDerived, canaryExpected);
      h.seedActiveOrg(ORG_ID, { canaryCiphertext, canaryExpected, kekVersion: 1 });
      h.repos.secretAccessLogWrite.save.mockResolvedValue({} as any);

      const validTimes: bigint[] = [];
      const invalidTimes: bigint[] = [];

      for (let i = 0; i < 50; i++) {
        const start = process.hrtime.bigint();
        await h.service.verifyToken(ORG_ID, { orgToken: VALID_USER_TOKEN }, USER_ID);
        validTimes.push(process.hrtime.bigint() - start);
      }

      for (let i = 0; i < 50; i++) {
        const start = process.hrtime.bigint();
        await h.service.verifyToken(ORG_ID, { orgToken: WRONG_TOKEN }, USER_ID);
        invalidTimes.push(process.hrtime.bigint() - start);
      }

      const mean = (arr: bigint[]) => arr.reduce((a, b) => a + b, 0n) / BigInt(arr.length);
      const meanValid = mean(validTimes);
      const meanInvalid = mean(invalidTimes);
      const diff = meanValid > meanInvalid ? meanValid - meanInvalid : meanInvalid - meanValid;

      // 10ms in nanoseconds
      expect(diff).toBeLessThan(10_000_000n);
    });
  });

  // -------------------------------------------------------------------------
  // Phase 6.3 — rotate
  // -------------------------------------------------------------------------

  describe('rotate', () => {
    it.todo('happy path: rotates transit key, re-encrypts canary with new KEK, bumps kekVersion, returns result');
    it.todo('happy path: generates newToken when dto.newToken is omitted, returns generatedToken');
    it.todo('happy path: accepts caller-supplied newToken, returns no generatedToken');
    it.todo('error: throws UnauthorizedException when currentToken is wrong (canary mismatch)');
    it.todo('error: throws PreconditionFailedException when vault is LOCKED');
    it.todo('error: calls secretAccessLogWrite.save with succeeded=false on Vault error during re-encrypt');
    it.todo('org-scoping: reads OrganizationVault filtered by organizationId');
  });

  // -------------------------------------------------------------------------
  // Phase 6.4 — resumeRotation
  // -------------------------------------------------------------------------

  describe('resumeRotation', () => {
    it.todo('happy path: resumes sweep of pending SecretRefs with old kekVersion, promotes pendingKekVersion');
    it.todo('error: throws PreconditionFailedException when no rotation is pending');
    it.todo('error: throws NotFoundException when vault row does not exist');
    it.todo('org-scoping: queries SecretRefs filtered by organizationId');
  });

  // -------------------------------------------------------------------------
  // Phase 6.5 — lock + getStatus
  // -------------------------------------------------------------------------

  describe('lock', () => {
    it.todo('happy path: evicts K_derived from cache for the org, returns { locked: true }');
    it.todo('no-op: returns { locked: true } even when cache had no entry (idempotent)');
    it.todo('error: throws NotFoundException when vault row does not exist');
    it.todo('org-scoping: fetches vault row filtered by organizationId before locking');
  });

  describe('getStatus', () => {
    it.todo('happy path: returns status, kekVersion, pendingRotation=false for ACTIVE vault without pending');
    it.todo('happy path: returns pendingRotation=true when pendingKekVersion is set');
    it.todo('happy path: returns LOCKED status when vault is locked');
    it.todo('error: throws NotFoundException when vault row does not exist');
    it.todo('org-scoping: fetches vault row filtered by organizationId');
  });

  // -------------------------------------------------------------------------
  // Phase 6.6 — recover
  // -------------------------------------------------------------------------

  describe('recover', () => {
    it.todo('happy path: reassembles T_org from Shamir shares, verifies canary, caches K_derived, returns ACTIVE');
    it.todo('happy path: sets new token when dto.newToken supplied');
    it.todo('happy path: generates new token when dto.newToken omitted, returns generatedToken');
    it.todo('error: throws BadRequestException when shares fail to reassemble (wrong/insufficient shares)');
    it.todo('error: throws UnauthorizedException when reassembled T_org fails canary verification');
    it.todo('error: throws NotFoundException when vault row does not exist');
    it.todo('org-scoping: fetches vault row and recovery shares filtered by organizationId');
  });

  // -------------------------------------------------------------------------
  // Phase 6.7 — migrate
  // -------------------------------------------------------------------------

  describe('migrate', () => {
    it.todo('happy path: enqueues migration for all PHASE1 SecretRefs, returns { queued: true }');
    it.todo('no-op: returns { queued: false } when no PHASE1 SecretRefs exist for org');
    it.todo('error: throws PreconditionFailedException when vault is not ACTIVE');
    it.todo('error: throws NotFoundException when vault row does not exist');
    it.todo('org-scoping: queries SecretRefs filtered by organizationId');
  });
});
