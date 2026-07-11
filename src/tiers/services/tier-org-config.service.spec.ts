import { TierOrgConfigService } from './tier-org-config.service.js';
import type { ProviderAllowlistService } from './provider-allowlist.service.js';
import type { Organization, TierOrgConfig } from '@kineticflux/shared-dto';

/**
 * SEC-B-03 (security review, Flux B Task 21): the >=2/no-starve allowlist
 * invariant must travel with the write, not the route — a second caller of
 * `update()` (event handler, bulk-config path, etc.) must not be able to
 * bypass it by skipping a controller-only check. These tests call the
 * service directly (no controller in the loop) to prove the invariant is
 * enforced regardless of caller.
 */
describe('TierOrgConfigService.update — >=2/no-starve invariant enforcement', () => {
  let repo: { save: jest.Mock };
  let repoRead: { findOne: jest.Mock };
  let organizationRepoRead: { findOne: jest.Mock };
  let providerAllowlist: { assertChangeKeepsCoverage: jest.Mock };
  let events: { emit: jest.Mock };
  let service: TierOrgConfigService;

  beforeEach(() => {
    repo = { save: jest.fn() };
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
    repoRead.findOne.mockResolvedValue(null);

    await expect(service.update('org-1', { providerAllowlist: ['anthropic'] }, 'user-1')).rejects.toThrow('would starve tier SWIFT v1');

    expect(providerAllowlist.assertChangeKeepsCoverage).toHaveBeenCalledWith(['anthropic']);
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('checks coverage BEFORE the org-existence lookup, preserving the prior controller-level ordering', async () => {
    providerAllowlist.assertChangeKeepsCoverage.mockRejectedValue(new Error('would starve tier SWIFT v1'));

    await expect(service.update('org-1', { providerAllowlist: ['anthropic'] }, 'user-1')).rejects.toThrow('would starve tier SWIFT v1');

    expect(organizationRepoRead.findOne).not.toHaveBeenCalled();
  });

  it('skips the coverage check when providerAllowlist is absent (disclosure-only patch)', async () => {
    repoRead.findOne.mockResolvedValue(null);
    repo.save.mockResolvedValue({ organizationId: 'org-1', providerAllowlist: [], modelDisclosure: true, standardFields: {} });

    await service.update('org-1', { modelDisclosure: true }, 'user-1');

    expect(providerAllowlist.assertChangeKeepsCoverage).not.toHaveBeenCalled();
  });

  it('persists and emits when the coverage check passes', async () => {
    repoRead.findOne.mockResolvedValue(null);
    repo.save.mockResolvedValue({ organizationId: 'org-1', providerAllowlist: ['anthropic', 'openai'], modelDisclosure: false, standardFields: {} });

    const result = await service.update('org-1', { providerAllowlist: ['anthropic', 'openai'] }, 'user-1');

    expect(providerAllowlist.assertChangeKeepsCoverage).toHaveBeenCalledWith(['anthropic', 'openai']);
    expect(repo.save).toHaveBeenCalled();
    expect(events.emit).toHaveBeenCalled();
    expect(result.providerAllowlist).toEqual(['anthropic', 'openai']);
  });
});
