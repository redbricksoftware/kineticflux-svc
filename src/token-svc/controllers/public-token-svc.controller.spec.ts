import { Test, TestingModule } from '@nestjs/testing';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PublicTokenSvcController } from './public-token-svc.controller.js';
import { TokenSvcClientService } from '../services/token-svc-client.service.js';

describe('PublicTokenSvcController', () => {
  let controller: PublicTokenSvcController;
  let clientMock: jest.Mocked<Pick<TokenSvcClientService, 'adminGet'>>;

  beforeEach(async () => {
    clientMock = { adminGet: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [PublicTokenSvcController],
      providers: [{ provide: TokenSvcClientService, useValue: clientMock }],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get(PublicTokenSvcController);
  });

  it('forwards GET credit/rate-cards to /v1/credit/rate-cards', async () => {
    const envelope = { items: [{ id: 'rc-1' }], nextCursor: null };
    clientMock.adminGet.mockResolvedValueOnce(envelope);

    const res = await controller.creditRateCards();

    expect(res).toBe(envelope);
    expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/credit/rate-cards');
  });

  it('forwards GET ai/status to /v1/ai/status', async () => {
    const status = { enabled: false };
    clientMock.adminGet.mockResolvedValueOnce(status);

    const res = await controller.aiStatus();

    expect(res).toBe(status);
    expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/ai/status');
  });
});
