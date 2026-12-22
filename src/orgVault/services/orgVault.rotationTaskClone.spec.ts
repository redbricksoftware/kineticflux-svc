/**
 * SVC-BUG-314 regression — the background task of rotateCommit must own its keys.
 *
 * Once they were the buffers of the K_derived cache, which wipes the ones it
 * drops. Verifying the token during a rotation then made the task encrypt DEKs
 * under an all-zero key: permanent, silent corruption.
 */

import { createTestHarness, OrgVaultTestHarness } from './orgVault.service.harness.spec.js';
import { deriveKDerived } from '../utils/hkdf.util.js';
import { buildCanary } from '../utils/canary.util.js';

describe('OrgVaultService — SVC-BUG-314: the rotation task owns its keys', () => {
  let h: OrgVaultTestHarness;

  const ORG_ID = 'org-bug314-clone';
  const CURRENT_TOKEN = 'aB3dEfGhJkMnPqRsTuVwXyZ1234567890aB3dEfGhJk';
  const NEW_TOKEN = 'zZ9yY8xX7wW6vV5uU4tT3sS2rR1qQ0pP9oO8nN7mM6lL';
  const CANARY_EXPECTED = 'kf-canary-v1';

  beforeEach(async () => {
    h = await createTestHarness();
  });

  afterEach(() => {
    h.resetMocks();
  });

  it('nothing that happens to the key cache reaches them', async () => {
    const kOld = deriveKDerived(CURRENT_TOKEN, ORG_ID);
    const kNew = deriveKDerived(NEW_TOKEN, ORG_ID);
    h.seedActiveOrg(ORG_ID, {
      canaryCiphertext: buildCanary(kOld, CANARY_EXPECTED),
      canaryExpected: CANARY_EXPECTED,
      kekVersion: 1,
      pendingKekVersion: 2,
      pendingCanaryCiphertext: buildCanary(kNew, CANARY_EXPECTED),
    });

    // Intercept the fire-and-forget task to inspect the EXACT buffers it received.
    const taskSpy = jest.spyOn(h.service as unknown as { runRotationTask: (...args: unknown[]) => Promise<void> }, 'runRotationTask').mockResolvedValue(undefined);
    await h.service.rotateCommit(ORG_ID, { currentToken: CURRENT_TOKEN, newToken: NEW_TOKEN }, 'user-bug314');
    const [change] = taskSpy.mock.calls[0] as [{ kOld: Buffer; kNew: Buffer }];

    await h.service.verifyToken(ORG_ID, { orgToken: CURRENT_TOKEN }, 'user-bug314');
    h.kDerivedCache.put(ORG_ID, 2, Buffer.alloc(32, 0x5a));
    h.kDerivedCache.dropAll();

    expect(change.kOld).toEqual(kOld);
    expect(change.kNew).toEqual(kNew);
  });
});
