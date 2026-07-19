/**
 * SVC-BUG-314 regression — rotateCommit must hand runRotationTask its OWN copies
 * of kOld / kNew, decoupled from the K_derived cache.
 *
 * The cache stores buffers BY REFERENCE and zeroes the previous `current` buffer
 * IN PLACE (KDerivedCacheService.setCurrent → zeroEntry → `entry.kDerived.fill(0)`)
 * before replacing it. rotateCommit stores the freshly-derived kNew/kOld in the
 * cache AND hands them to a fire-and-forget async rewrap task. verifyToken / lock
 * / rotate do NOT take the rotation lock, so a concurrent call to any of them
 * calling setCurrent → zeroEntry mid-rotation would zero the very buffer the
 * background rewrap is still reading → later batches wrap DEKs under an ALL-ZERO
 * key (permanent, silent corruption).
 *
 * The fix: rotateCommit passes `Buffer.from(kOld)` / `Buffer.from(kNew)` clones to
 * the task, so cache zeroing can never reach the in-flight rewrap key. This test
 * proves the decoupling deterministically (no timing race).
 */

import { createTestHarness, OrgVaultTestHarness } from './orgVault.service.harness.spec.js';
import { deriveKDerived } from '../utils/hkdf.util.js';
import { buildCanary } from '../utils/canary.util.js';

describe('OrgVaultService — SVC-BUG-314: rotateCommit clones kOld/kNew for the rotation task', () => {
  let h: OrgVaultTestHarness;

  const ORG_ID = 'org-bug314-clone';
  const USER_ID = 'user-bug314';
  const CURRENT_TOKEN = 'aB3dEfGhJkMnPqRsTuVwXyZ1234567890aB3dEfGhJk';
  const NEW_TOKEN = 'zZ9yY8xX7wW6vV5uU4tT3sS2rR1qQ0pP9oO8nN7mM6lL';
  const CANARY_EXPECTED = 'kf-canary-v1';

  beforeEach(async () => {
    h = await createTestHarness();
  });

  afterEach(() => {
    h.resetMocks();
  });

  it('hands runRotationTask buffers decoupled from the cache, so a concurrent cache zeroEntry cannot corrupt the in-flight rewrap key', async () => {
    const kOld = deriveKDerived(CURRENT_TOKEN, ORG_ID);
    const kNew = deriveKDerived(NEW_TOKEN, ORG_ID);
    const canaryCiphertext = buildCanary(kOld, CANARY_EXPECTED);
    const pendingCanaryCiphertext = buildCanary(kNew, CANARY_EXPECTED);
    h.seedActiveOrg(ORG_ID, {
      canaryCiphertext,
      canaryExpected: CANARY_EXPECTED,
      kekVersion: 1,
      pendingKekVersion: 2,
      pendingCanaryCiphertext,
      transitKeyName: `org-kek-${ORG_ID}`,
    });

    // Intercept the fire-and-forget rewrap task so we can inspect the EXACT
    // buffers it received without running the (vault-dependent) rewrap loop.
    const taskSpy = jest.spyOn(h.service as unknown as { runRotationTask: (...args: unknown[]) => Promise<void> }, 'runRotationTask').mockResolvedValue(undefined);

    await h.service.rotateCommit(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, USER_ID);

    expect(taskSpy).toHaveBeenCalledTimes(1);
    const [, , taskKOld, taskKNew] = taskSpy.mock.calls[0] as [unknown, unknown, Buffer, Buffer];

    // The cache holds the ORIGINAL derived buffers: setPrevious(kOld) @ v1,
    // setCurrent(kNew) @ v2 (the pendingKekVersion).
    const cacheKNew = h.kDerivedCache.getForKekVersion(ORG_ID, 2);
    const cacheKOld = h.kDerivedCache.getForKekVersion(ORG_ID, 1);
    expect(cacheKNew).toBeDefined();
    expect(cacheKOld).toBeDefined();

    // Decoupled: a DIFFERENT buffer instance from the cache's, but identical bytes.
    expect(taskKNew).not.toBe(cacheKNew);
    expect(taskKOld).not.toBe(cacheKOld);
    expect(Buffer.compare(taskKNew, cacheKNew as Buffer)).toBe(0);
    expect(Buffer.compare(taskKOld, cacheKOld as Buffer)).toBe(0);
    // Sanity: the key handed to the task is non-zero to begin with.
    expect(taskKNew.some((b) => b !== 0)).toBe(true);

    // Simulate a concurrent verifyToken / lock / rotate landing mid-rotation:
    // setCurrent zeroes the existing `current` buffer IN PLACE before replacing it.
    h.kDerivedCache.setCurrent(ORG_ID, {
      kDerived: Buffer.alloc(32, 0x5a),
      kekVersion: 3,
      populatedAt: new Date(),
      populatedBy: 'verify-token',
    });

    // The cache's former `current` buffer is now all-zero (the in-place zeroize)...
    expect((cacheKNew as Buffer).every((b) => b === 0)).toBe(true);
    // ...but the task's clone is UNTOUCHED. Before the fix, the task held the SAME
    // reference the cache just zeroed, so the rewrap key would be all-zero here.
    expect(taskKNew.some((b) => b !== 0)).toBe(true);
    expect(taskKNew.every((b) => b === 0)).toBe(false);
  });
});
