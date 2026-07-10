import { OrgTierConfigController } from './orgTierConfig.controller.js';
import type { TierOrgConfigService } from '../services/tier-org-config.service.js';
import type { ProviderAllowlistService } from '../services/provider-allowlist.service.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';

describe('OrgTierConfigController', () => {
  let tierOrgConfig: { getForOrg: jest.Mock; update: jest.Mock };
  let providerAllowlist: { assertChangeKeepsCoverage: jest.Mock };
  let ctrl: OrgTierConfigController;

  beforeEach(() => {
    tierOrgConfig = { getForOrg: jest.fn(), update: jest.fn() };
    providerAllowlist = { assertChangeKeepsCoverage: jest.fn().mockResolvedValue(undefined) };
    ctrl = new OrgTierConfigController(tierOrgConfig as unknown as TierOrgConfigService, providerAllowlist as unknown as ProviderAllowlistService);
  });

  it('GET returns the org tier-policy view', async () => {
    tierOrgConfig.getForOrg.mockResolvedValue({ providerAllowlist: ['anthropic'], modelDisclosure: false, updatedAt: null });
    const result = await ctrl.get('org-1');
    expect(tierOrgConfig.getForOrg).toHaveBeenCalledWith('org-1');
    expect(result).toEqual({ providerAllowlist: ['anthropic'], modelDisclosure: false, updatedAt: null });
  });

  it('PATCH checks coverage BEFORE persisting when providerAllowlist is present', async () => {
    tierOrgConfig.update.mockResolvedValue({ providerAllowlist: ['anthropic', 'openai'], modelDisclosure: false, updatedAt: null });
    const user = { sub: 'user-1' } as RequestUser;

    await ctrl.patch('org-1', user, { providerAllowlist: ['anthropic', 'openai'] });

    expect(providerAllowlist.assertChangeKeepsCoverage).toHaveBeenCalledWith(['anthropic', 'openai']);
    expect(tierOrgConfig.update).toHaveBeenCalledWith('org-1', { providerAllowlist: ['anthropic', 'openai'] }, 'user-1');
  });

  it('PATCH skips the coverage check when providerAllowlist is absent (disclosure-only patch)', async () => {
    tierOrgConfig.update.mockResolvedValue({ providerAllowlist: [], modelDisclosure: true, updatedAt: null });
    const user = { sub: 'user-1' } as RequestUser;

    await ctrl.patch('org-1', user, { modelDisclosure: true });

    expect(providerAllowlist.assertChangeKeepsCoverage).not.toHaveBeenCalled();
    expect(tierOrgConfig.update).toHaveBeenCalledWith('org-1', { modelDisclosure: true }, 'user-1');
  });

  it('PATCH propagates a starve-rejection from the coverage check and never calls update', async () => {
    providerAllowlist.assertChangeKeepsCoverage.mockRejectedValue(new Error('would starve tier SWIFT v1'));
    const user = { sub: 'user-1' } as RequestUser;

    await expect(ctrl.patch('org-1', user, { providerAllowlist: ['anthropic'] })).rejects.toThrow('would starve tier SWIFT v1');
    expect(tierOrgConfig.update).not.toHaveBeenCalled();
  });
});
