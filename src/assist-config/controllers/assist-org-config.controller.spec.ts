import { AssistModeENUM, AssistProviderENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistOrgConfigController } from './assist-org-config.controller.js';
import type { AssistConfigService } from '../services/assist-config.service.js';
import type { AssistModelRegistryService } from '../services/assist-model-registry.service.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';

describe('AssistOrgConfigController', () => {
  let svc: { getOrgConfigView: jest.Mock; updateOrgConfig: jest.Mock; listOllamaModels: jest.Mock };
  let models: { list: jest.Mock };
  let ctrl: AssistOrgConfigController;

  beforeEach(() => {
    svc = { getOrgConfigView: jest.fn(), updateOrgConfig: jest.fn(), listOllamaModels: jest.fn().mockResolvedValue({ models: [] }) };
    models = { list: jest.fn() };
    ctrl = new AssistOrgConfigController(svc as unknown as AssistConfigService, models as unknown as AssistModelRegistryService);
  });

  it('GET returns view DTO without API key fields', async () => {
    svc.getOrgConfigView.mockResolvedValue({ mode: AssistModeENUM.ORG_KEY, provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', hasApiKey: true, updatedAt: null });
    const result = await ctrl.get('org-1');
    expect(result).toEqual({ mode: AssistModeENUM.ORG_KEY, provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', hasApiKey: true, updatedAt: null });
    expect(JSON.stringify(result)).not.toContain('apiKey');
  });

  it('PATCH forwards orgId, user.sub, flattened org-scoped permissions, and body to service', async () => {
    svc.updateOrgConfig.mockResolvedValue(undefined);
    svc.getOrgConfigView.mockResolvedValue({ mode: AssistModeENUM.DISABLED, provider: null, modelId: null, hasApiKey: false, updatedAt: null });
    const user = {
      sub: 'user-1',
      userPermissions: [
        { organizationId: 'org-1', permissions: [PermissionENUM.ASSIST_ORG_CONFIGURE] },
        { organizationId: 'org-2', permissions: [PermissionENUM.ASSIST_ORG_CONFIGURE] }, // wrong org, must be excluded
      ],
    };
    await ctrl.patch('org-1', user as unknown as RequestUser, { mode: AssistModeENUM.DISABLED }, user);
    expect(svc.updateOrgConfig).toHaveBeenCalledWith('org-1', 'user-1', [PermissionENUM.ASSIST_ORG_CONFIGURE], { mode: AssistModeENUM.DISABLED });
  });

  it('PATCH includes platform-level permissions (org-id null) so platform admin gets upward transitions', async () => {
    svc.updateOrgConfig.mockResolvedValue(undefined);
    svc.getOrgConfigView.mockResolvedValue({ mode: AssistModeENUM.PLATFORM_KEY, provider: null, modelId: null, hasApiKey: false, updatedAt: null });
    const user = {
      sub: 'platform-admin',
      userPermissions: [{ organizationId: null, permissions: [PermissionENUM.ASSIST_PLATFORM_CONFIGURE] }],
    };
    await ctrl.patch('org-1', user as unknown as RequestUser, { mode: AssistModeENUM.PLATFORM_KEY }, user);
    expect(svc.updateOrgConfig).toHaveBeenCalledWith('org-1', 'platform-admin', [PermissionENUM.ASSIST_PLATFORM_CONFIGURE], { mode: AssistModeENUM.PLATFORM_KEY });
  });

  it('PATCH during impersonation has the rights of the target, and names the administrator (svc-1003-02)', async () => {
    const staff = { sub: 'staff', userPermissions: [{ organizationId: null, permissions: [PermissionENUM.PLATFORM_ADMIN] }] } as RequestUser;
    await ctrl.patch('org-1', staff, { mode: AssistModeENUM.PLATFORM_KEY }, { sub: 'target', userPermissions: [{ organizationId: 'org-1', permissions: [PermissionENUM.ASSIST_ORG_CONFIGURE] }] });
    expect(svc.updateOrgConfig).toHaveBeenCalledWith('org-1', 'staff', [PermissionENUM.ASSIST_ORG_CONFIGURE], { mode: AssistModeENUM.PLATFORM_KEY });
  });

  // ASMISC-11: with no baseUrl query param the default is '' (matching the
  // platform controller), so the service short-circuits to { models: [] } with
  // no SSRF/DNS probe — not the old localhost:11434 default.
  it('listOllamaModels defaults baseUrl to "" (no localhost probe) when the param is omitted', async () => {
    const result = await ctrl.listOllamaModels();
    expect(svc.listOllamaModels).toHaveBeenCalledWith('');
    expect(result).toEqual({ models: [] });
  });

  // Bug fix: org admins (ASSIST_ORG_CONFIGURE) can read the curated model catalog
  // from this org-scoped route instead of the platform-admin-only
  // /admin/assist-config/models (which 403s for non-platform-admins and left the
  // org "use our own key" model dropdown empty).
  it('GET models returns the curated registry list', async () => {
    const entries = [{ id: 'claude-opus-5-6', label: 'Claude Opus 5.6', inputPricePerMTok: '15.000000', outputPricePerMTok: '75.000000' }];
    models.list.mockReturnValue(entries);
    const result = await ctrl.listModels();
    expect(models.list).toHaveBeenCalled();
    expect(result).toEqual(entries);
  });
});
