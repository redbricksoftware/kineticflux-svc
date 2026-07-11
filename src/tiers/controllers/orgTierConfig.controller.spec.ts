import { OrgTierConfigController } from './orgTierConfig.controller.js';
import type { TierOrgConfigService } from '../services/tier-org-config.service.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';

/**
 * SEC-B-03 (security review, Flux B Task 21): the >=2/no-starve invariant
 * moved from this controller into TierOrgConfigService.update() so it
 * travels with every write path, not just this route (see
 * tier-org-config.service.spec.ts for invariant-enforcement coverage). The
 * mock boundary here shifted accordingly: these tests assert the controller
 * is a thin pass-through to the service and propagates whatever the service
 * throws — they no longer assert a controller-level call to
 * ProviderAllowlistService, which the controller no longer makes.
 */
describe('OrgTierConfigController', () => {
  let tierOrgConfig: { getForOrg: jest.Mock; update: jest.Mock };
  let ctrl: OrgTierConfigController;

  beforeEach(() => {
    tierOrgConfig = { getForOrg: jest.fn(), update: jest.fn() };
    ctrl = new OrgTierConfigController(tierOrgConfig as unknown as TierOrgConfigService);
  });

  it('GET returns the org tier-policy view', async () => {
    tierOrgConfig.getForOrg.mockResolvedValue({ providerAllowlist: ['anthropic'], modelDisclosure: false, updatedAt: null });
    const result = await ctrl.get('org-1');
    expect(tierOrgConfig.getForOrg).toHaveBeenCalledWith('org-1');
    expect(result).toEqual({ providerAllowlist: ['anthropic'], modelDisclosure: false, updatedAt: null });
  });

  it('PATCH delegates directly to the service when providerAllowlist is present', async () => {
    tierOrgConfig.update.mockResolvedValue({ providerAllowlist: ['anthropic', 'openai'], modelDisclosure: false, updatedAt: null });
    const user = { sub: 'user-1' } as RequestUser;

    await ctrl.patch('org-1', user, { providerAllowlist: ['anthropic', 'openai'] });

    expect(tierOrgConfig.update).toHaveBeenCalledWith('org-1', { providerAllowlist: ['anthropic', 'openai'] }, 'user-1');
  });

  it('PATCH delegates directly to the service when providerAllowlist is absent (disclosure-only patch)', async () => {
    tierOrgConfig.update.mockResolvedValue({ providerAllowlist: [], modelDisclosure: true, updatedAt: null });
    const user = { sub: 'user-1' } as RequestUser;

    await ctrl.patch('org-1', user, { modelDisclosure: true });

    expect(tierOrgConfig.update).toHaveBeenCalledWith('org-1', { modelDisclosure: true }, 'user-1');
  });

  it('PATCH propagates a starve-rejection thrown by the service (400 shape preserved via GlobalExceptionFilter)', async () => {
    tierOrgConfig.update.mockRejectedValue(new Error('would starve tier SWIFT v1'));
    const user = { sub: 'user-1' } as RequestUser;

    await expect(ctrl.patch('org-1', user, { providerAllowlist: ['anthropic'] })).rejects.toThrow('would starve tier SWIFT v1');
  });
});
