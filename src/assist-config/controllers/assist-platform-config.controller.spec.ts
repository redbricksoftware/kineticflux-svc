import { AssistProviderENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistPlatformConfigController } from './assist-platform-config.controller.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import type { AssistConfigService } from '../services/assist-config.service.js';
import type { AssistModelRegistryService } from '../services/assist-model-registry.service.js';

describe('AssistPlatformConfigController', () => {
  let svc: { getPlatformConfigView: jest.Mock; updatePlatformConfig: jest.Mock };
  let models: { list: jest.Mock };
  let ctrl: AssistPlatformConfigController;

  beforeEach(() => {
    svc = { getPlatformConfigView: jest.fn(), updatePlatformConfig: jest.fn() };
    models = { list: jest.fn() };
    ctrl = new AssistPlatformConfigController(svc as unknown as AssistConfigService, models as unknown as AssistModelRegistryService);
  });

  it('GET returns the view DTO and never echoes the API key', async () => {
    svc.getPlatformConfigView.mockResolvedValue({ provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-4-7', hasApiKey: true, updatedAt: '2026-05-04T00:00:00.000Z' });
    const result = await ctrl.get();
    expect(result).toEqual({ provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-4-7', hasApiKey: true, updatedAt: '2026-05-04T00:00:00.000Z' });
    expect(JSON.stringify(result)).not.toContain('apiKey');
  });

  it('PATCH forwards user.sub and flattened platform permissions to service', async () => {
    svc.updatePlatformConfig.mockResolvedValue(undefined);
    svc.getPlatformConfigView.mockResolvedValue({ provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-4-7', hasApiKey: true, updatedAt: '2026-05-04T00:00:00.000Z' });
    const user: RequestUser = {
      sub: 'user-1',
      username: 'test@example.com',
      tokenVersion: 1,
      userPermissions: [{ organizationId: null, permissions: [PermissionENUM.ASSIST_PLATFORM_CONFIGURE] }],
      mustChangePassword: false,
    };
    await ctrl.patch(user, { apiKey: 'sk-ant-1' });
    expect(svc.updatePlatformConfig).toHaveBeenCalledWith('user-1', [PermissionENUM.ASSIST_PLATFORM_CONFIGURE], { apiKey: 'sk-ant-1' });
  });

  it('PATCH only flattens platform-scoped (organizationId === null) permissions', async () => {
    svc.updatePlatformConfig.mockResolvedValue(undefined);
    svc.getPlatformConfigView.mockResolvedValue({ provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-4-7', hasApiKey: true, updatedAt: '2026-05-04T00:00:00.000Z' });
    const user: RequestUser = {
      sub: 'user-2',
      username: 'test2@example.com',
      tokenVersion: 1,
      userPermissions: [
        { organizationId: 'org-abc', permissions: [PermissionENUM.FLOW_EDIT] },
        { organizationId: null, permissions: [PermissionENUM.ASSIST_PLATFORM_CONFIGURE] },
      ],
      mustChangePassword: false,
    };
    await ctrl.patch(user, { modelId: 'claude-sonnet-4-6' });
    expect(svc.updatePlatformConfig).toHaveBeenCalledWith('user-2', [PermissionENUM.ASSIST_PLATFORM_CONFIGURE], { modelId: 'claude-sonnet-4-6' });
  });

  it('PATCH returns the view DTO after update', async () => {
    svc.updatePlatformConfig.mockResolvedValue(undefined);
    const view = { provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-4-7', hasApiKey: true, updatedAt: '2026-05-04T00:00:00.000Z' };
    svc.getPlatformConfigView.mockResolvedValue(view);
    const user: RequestUser = {
      sub: 'user-1',
      username: 'u',
      tokenVersion: 1,
      userPermissions: [{ organizationId: null, permissions: [PermissionENUM.ASSIST_PLATFORM_CONFIGURE] }],
      mustChangePassword: false,
    };
    const result = await ctrl.patch(user, { apiKey: 'sk-ant-1' });
    expect(result).toBe(view);
  });

  it('GET /models returns the registry list', async () => {
    models.list.mockReturnValue([{ id: 'claude-opus-4-7', label: 'Claude Opus 4.7', inputPricePerMTok: '5.000000', outputPricePerMTok: '25.000000' }]);
    const result = await ctrl.listModels();
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('claude-opus-4-7');
  });
});
