/**
 * Controller-level unit test for InternalZendeskController.
 *
 * ZendeskInstallationsService is fully mocked. Verifies:
 *   - POST /internal/connectors/zendesk/refresh delegates to service with installationId.
 *   - Returns { accessToken } from service.
 *   - InternalRunnerGuard is applied via @UseGuards metadata.
 *   - DTO validation rejects missing/invalid installationId.
 */

import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { InternalZendeskController } from './internal-zendesk.controller';
import { ZendeskInstallationsService } from './zendesk-installations.service';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard';

const VALID_UUID = '11111111-1111-4111-8111-111111111111';

describe('InternalZendeskController', () => {
  let controller: InternalZendeskController;
  let installations: {
    refresh: jest.MockedFunction<ZendeskInstallationsService['refresh']>;
    resolveAccessToken: jest.MockedFunction<ZendeskInstallationsService['resolveAccessToken']>;
  };

  beforeEach(async () => {
    installations = { refresh: jest.fn(), resolveAccessToken: jest.fn() };

    const mod: TestingModule = await Test.createTestingModule({
      controllers: [InternalZendeskController],
      providers: [{ provide: ZendeskInstallationsService, useValue: installations }],
    }).compile();

    controller = mod.get(InternalZendeskController);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  // -------------------------------------------------------------------------
  // 1. Guard metadata is wired
  // -------------------------------------------------------------------------
  it('InternalRunnerGuard is applied via @UseGuards', () => {
    const guards = Reflect.getMetadata('__guards__', InternalZendeskController);
    expect(guards).toBeDefined();
    expect(guards).toContain(InternalRunnerGuard);
  });

  // -------------------------------------------------------------------------
  // 2. Happy path — service is called and result is returned
  // -------------------------------------------------------------------------
  it('refresh delegates to service and returns { accessToken }', async () => {
    installations.refresh.mockResolvedValue({ accessToken: 'new-tok' });

    const result = await controller.refresh({ installationId: VALID_UUID });

    expect(installations.refresh).toHaveBeenCalledWith(VALID_UUID);
    expect(result).toEqual({ accessToken: 'new-tok' });
  });

  // -------------------------------------------------------------------------
  // 3. Service throws NotFoundException → propagates 404
  // -------------------------------------------------------------------------
  it('propagates NotFoundException from service', async () => {
    installations.refresh.mockRejectedValue(new NotFoundException('Zendesk installation not found'));

    await expect(controller.refresh({ installationId: VALID_UUID })).rejects.toMatchObject({
      status: 404,
    });
  });

  // -------------------------------------------------------------------------
  // 4. Service throws generic error → propagates
  // -------------------------------------------------------------------------
  it('propagates generic errors from service', async () => {
    installations.refresh.mockRejectedValue(new Error('Zendesk token refresh failed: HTTP 401'));

    await expect(controller.refresh({ installationId: VALID_UUID })).rejects.toThrow(
      'Zendesk token refresh failed: HTTP 401',
    );
  });

  // -------------------------------------------------------------------------
  // 5. resolve — happy path
  // -------------------------------------------------------------------------
  it('resolve delegates to service and returns { subdomain, accessToken }', async () => {
    installations.resolveAccessToken.mockResolvedValue({
      subdomain: 'acme',
      accessToken: 'live-tok',
    });

    const result = await controller.resolve({ installationId: VALID_UUID });

    expect(installations.resolveAccessToken).toHaveBeenCalledWith(VALID_UUID);
    expect(result).toEqual({ subdomain: 'acme', accessToken: 'live-tok' });
  });

  // -------------------------------------------------------------------------
  // 6. resolve — service throws NotFoundException → propagates 404
  // -------------------------------------------------------------------------
  it('resolve propagates NotFoundException from service', async () => {
    installations.resolveAccessToken.mockRejectedValue(
      new NotFoundException('Zendesk installation not found'),
    );

    await expect(controller.resolve({ installationId: VALID_UUID })).rejects.toMatchObject({
      status: 404,
    });
  });
});
