import { TierOrgConfigService } from './tier-org-config.service.js';
import type { ProviderAllowlistService } from './provider-allowlist.service.js';
import type { Organization, TierOrgConfig } from '@kineticflux/shared-dto';

/**
 * SEC-B-03 (security review, Flux B Task 21): the no-starve allowlist
 * invariant must travel with the write, not the route — a second caller of
 * `update()` (event handler, bulk-config path, etc.) must not be able to
 * bypass it by skipping a controller-only check. These tests call the
 * service directly (no controller in the loop) to prove the invariant is
 * enforced regardless of caller.
 *
 * SVC-SEC-121 (W10.1) adds the merge-base half: `update()` is a
 * read-modify-write of a security control, so its base must come from the
 * WRITER under a row lock, never from the read replica.
 */
describe('TierOrgConfigService.update — no-starve invariant enforcement', () => {
  let em: { findOne: jest.Mock; save: jest.Mock };
  let repo: { findOne: jest.Mock; manager: { transaction: jest.Mock } };
  let repoRead: { findOne: jest.Mock };
  let organizationRepoRead: { findOne: jest.Mock };
  let providerAllowlist: { assertChangeKeepsCoverage: jest.Mock };
  let events: { emit: jest.Mock };
  let service: TierOrgConfigService;

  beforeEach(() => {
    em = { findOne: jest.fn().mockResolvedValue(null), save: jest.fn() };
    repo = {
      findOne: jest.fn().mockResolvedValue({ providerAllowlist: ['openai'] }),
      manager: {
        transaction: jest.fn(async (cb: (m: typeof em) => Promise<unknown>) => cb(em)),
      },
    };
    repoRead = { findOne: jest.fn() };
    organizationRepoRead = { findOne: jest.fn().mockResolvedValue({ organizationId: 'org-1' }) };
    providerAllowlist = { assertChangeKeepsCoverage: jest.fn().mockResolvedValue(undefined) };
    events = { emit: jest.fn() };
    service = new TierOrgConfigService(
      repo as unknown as import('typeorm').Repository<TierOrgConfig>,
      repoRead as unknown as import('typeorm').Repository<TierOrgConfig>,
      organizationRepoRead as unknown as import('typeorm').Repository<Organization>,
      events as unknown as import('../../shared/events/kfEventEmitterV2.service.js').KFEventEmitterV2,
      providerAllowlist as unknown as ProviderAllowlistService,
    );
  });

  it('rejects a starving patch called directly on the service (no controller involved) and never persists', async () => {
    providerAllowlist.assertChangeKeepsCoverage.mockRejectedValue(new Error('would starve tier SWIFT v1'));

    await expect(service.update('org-1', { providerAllowlist: ['anthropic'] }, 'user-1')).rejects.toThrow('would starve tier SWIFT v1');

    expect(providerAllowlist.assertChangeKeepsCoverage).toHaveBeenCalledWith(['openai'], ['anthropic']);
    expect(em.save).not.toHaveBeenCalled();
    expect(repo.manager.transaction).not.toHaveBeenCalled();
  });

  it('checks coverage BEFORE the org-existence lookup, preserving the prior controller-level ordering', async () => {
    providerAllowlist.assertChangeKeepsCoverage.mockRejectedValue(new Error('would starve tier SWIFT v1'));

    await expect(service.update('org-1', { providerAllowlist: ['anthropic'] }, 'user-1')).rejects.toThrow('would starve tier SWIFT v1');

    expect(organizationRepoRead.findOne).not.toHaveBeenCalled();
  });

  it('skips the coverage check when providerAllowlist is absent (disclosure-only patch)', async () => {
    em.save.mockResolvedValue({ organizationId: 'org-1', providerAllowlist: [], modelDisclosure: true, standardFields: {} });

    await service.update('org-1', { modelDisclosure: true }, 'user-1');

    expect(providerAllowlist.assertChangeKeepsCoverage).not.toHaveBeenCalled();
  });

  it('persists and emits when the coverage check passes', async () => {
    em.save.mockResolvedValue({ organizationId: 'org-1', providerAllowlist: ['anthropic', 'openai'], modelDisclosure: false, standardFields: {} });

    const result = await service.update('org-1', { providerAllowlist: ['anthropic', 'openai'] }, 'user-1');

    expect(providerAllowlist.assertChangeKeepsCoverage).toHaveBeenCalledWith(['openai'], ['anthropic', 'openai']);
    expect(em.save).toHaveBeenCalled();
    expect(events.emit).toHaveBeenCalled();
    expect(result.providerAllowlist).toEqual(['anthropic', 'openai']);
  });

  // ─── SVC-SEC-121 — merge base must come from the writer, under a row lock ───

  it('reads the merge base from the WRITER inside a transaction, never from the read replica', async () => {
    em.save.mockResolvedValue({ organizationId: 'org-1', providerAllowlist: ['anthropic'], modelDisclosure: true, standardFields: {} });

    await service.update('org-1', { modelDisclosure: true }, 'user-1');

    expect(repo.manager.transaction).toHaveBeenCalledTimes(1);
    expect(em.findOne).toHaveBeenCalledTimes(1);
    // Negative control: the replica repo is NOT consulted for the merge base.
    expect(repoRead.findOne).not.toHaveBeenCalled();
  });

  it('takes a pessimistic_write lock on the config row so a concurrent PATCH cannot interleave read→save', async () => {
    em.save.mockResolvedValue({ organizationId: 'org-1', providerAllowlist: [], modelDisclosure: true, standardFields: {} });

    await service.update('org-1', { modelDisclosure: true }, 'user-1');

    const [, opts] = em.findOne.mock.calls[0] as [unknown, { where: { organizationId: string }; lock: { mode: string } }];
    expect(opts.where).toEqual({ organizationId: 'org-1' });
    expect(opts.lock).toEqual({ mode: 'pessimistic_write' });
  });

  it('a disclosure-only PATCH preserves the WRITER allowlist — a stale replica value can no longer revert a just-tightened control', async () => {
    // The regression: the replica still serves the pre-tightening (wide) list...
    repoRead.findOne.mockResolvedValue({ organizationId: 'org-1', providerAllowlist: ['anthropic', 'openai', 'google'], modelDisclosure: false });
    // ...while the writer already holds the tightened one.
    em.findOne.mockResolvedValue({ organizationId: 'org-1', providerAllowlist: ['anthropic', 'openai'], modelDisclosure: false });
    em.save.mockImplementation((_entity: unknown, row: TierOrgConfig) => Promise.resolve({ ...row, standardFields: {} }));

    const result = await service.update('org-1', { modelDisclosure: true }, 'user-1');

    const [, saved] = em.save.mock.calls[0] as [unknown, TierOrgConfig];
    expect(saved.providerAllowlist).toEqual(['anthropic', 'openai']);
    expect(saved.modelDisclosure).toBe(true);
    expect(result.providerAllowlist).toEqual(['anthropic', 'openai']);
    // The audit event must carry the true post-write state, not the clobbered one.
    expect(events.emit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ providerAllowlist: ['anthropic', 'openai'] }));
  });
});
