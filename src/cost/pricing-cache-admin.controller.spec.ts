import { Test } from '@nestjs/testing';
import { PricingCacheAdminController } from './pricing-cache-admin.controller.js';
import { PricingCacheService } from './pricing-cache.service.js';
import { AccessTokenGuard } from '../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../auth/guards/permissionsREST.guard.js';

describe('PricingCacheAdminController', () => {
  let ctrl: PricingCacheAdminController;
  let cache: { forceRefresh: jest.Mock; list: jest.Mock };

  beforeEach(async () => {
    cache = {
      forceRefresh: jest.fn().mockResolvedValue(undefined),
      list: jest.fn().mockReturnValue([
        { id: 'claude-opus-5-6', inputPerMtok: 5, outputPerMtok: 25 },
        { id: 'claude-haiku-5-5', inputPerMtok: 1, outputPerMtok: 5 },
      ]),
    };

    const module = await Test.createTestingModule({
      controllers: [PricingCacheAdminController],
      providers: [{ provide: PricingCacheService, useValue: cache }],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .compile();

    ctrl = module.get(PricingCacheAdminController);
  });

  it('forces a refresh and returns the post-refresh model count', async () => {
    const res = await ctrl.refresh();
    expect(cache.forceRefresh).toHaveBeenCalledTimes(1);
    expect(res).toEqual({ modelCount: 2 });
  });

  it('propagates errors from forceRefresh', async () => {
    cache.forceRefresh.mockRejectedValueOnce(new Error('token-svc down'));
    await expect(ctrl.refresh()).rejects.toThrow('token-svc down');
  });
});
