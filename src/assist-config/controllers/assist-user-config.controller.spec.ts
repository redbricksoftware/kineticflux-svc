import { AssistProviderENUM } from '@kineticflux/shared-dto';
import type { AssistUserConfigViewDTO, UpdateAssistUserConfigDTO } from '@kineticflux/shared-dto';
import type { AssistModelRegistryService } from '../services/assist-model-registry.service.js';
import type { AssistUserConfigService } from '../services/assist-user-config.service.js';
import { AssistUserConfigController } from './assist-user-config.controller.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';

// ─── helpers ─────────────────────────────────────────────────────────────────

function makeSvcMock(): jest.Mocked<Pick<AssistUserConfigService, 'getMyConfigView' | 'upsertMyConfig' | 'deleteMyConfig'>> {
  return {
    getMyConfigView: jest.fn(),
    upsertMyConfig: jest.fn(),
    deleteMyConfig: jest.fn(),
  };
}

function makeUser(sub: string): RequestUser {
  return {
    sub,
    username: 'test@test.com',
    tokenVersion: 1,
    userPermissions: [],
    mustChangePassword: false,
  };
}

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const USER_ID = 'user-xyz';

const emptyView: AssistUserConfigViewDTO = {
  provider: null,
  modelId: null,
  hasApiKey: false,
  baseUrl: null,
  updatedAt: null,
};

const populatedView: AssistUserConfigViewDTO = {
  provider: AssistProviderENUM.ANTHROPIC,
  modelId: 'claude-opus-5-6',
  hasApiKey: true,
  baseUrl: null,
  updatedAt: new Date().toISOString(),
};

// ─── Suite ───────────────────────────────────────────────────────────────────

describe('AssistUserConfigController', () => {
  let controller: AssistUserConfigController;
  let svc: ReturnType<typeof makeSvcMock>;
  let user: RequestUser;
  const entry = { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', provider: AssistProviderENUM.OPENAI, inputPricePerMTok: '2.000000', outputPricePerMTok: '10.000000' };
  const models = { list: () => [entry] };

  beforeEach(() => {
    svc = makeSvcMock();
    controller = new AssistUserConfigController(svc as unknown as AssistUserConfigService, models as unknown as AssistModelRegistryService);
    user = makeUser(USER_ID);
  });

  it('lists the models a member can pick for a personal key', () => {
    expect(controller.listModels()).toEqual([entry]);
  });

  // ─── GET /me ────────────────────────────────────────────────────────────────

  describe('getMine', () => {
    it('delegates to svc.getMyConfigView with orgId and user.sub (NOT a path/body param)', async () => {
      svc.getMyConfigView.mockResolvedValue(emptyView);
      const result = await controller.getMine(ORG_ID, user);
      expect(svc.getMyConfigView).toHaveBeenCalledWith(ORG_ID, USER_ID);
      expect(result).toBe(emptyView);
    });

    it('returns the populated view when a config exists', async () => {
      svc.getMyConfigView.mockResolvedValue(populatedView);
      const result = await controller.getMine(ORG_ID, user);
      expect(result.hasApiKey).toBe(true);
      expect(result.provider).toBe(AssistProviderENUM.ANTHROPIC);
    });

    it('never passes a different userId — always uses user.sub from token', async () => {
      svc.getMyConfigView.mockResolvedValue(emptyView);
      const anotherUser = makeUser('attacker-id');
      await controller.getMine(ORG_ID, anotherUser);
      expect(svc.getMyConfigView).toHaveBeenCalledWith(ORG_ID, 'attacker-id');
      // The controller uses the token's sub, so 'user-xyz' should NOT appear
      expect(svc.getMyConfigView).not.toHaveBeenCalledWith(ORG_ID, USER_ID);
    });
  });

  // ─── PATCH /me ──────────────────────────────────────────────────────────────

  describe('patchMine', () => {
    it('delegates to svc.upsertMyConfig with orgId, user.sub, and body', async () => {
      svc.upsertMyConfig.mockResolvedValue(populatedView);
      const body: UpdateAssistUserConfigDTO = { provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', apiKey: 'sk-ant-test' };
      const result = await controller.patchMine(ORG_ID, user, body);
      expect(svc.upsertMyConfig).toHaveBeenCalledWith(ORG_ID, USER_ID, body);
      expect(result).toBe(populatedView);
    });

    it('uses user.sub from token, not any param', async () => {
      svc.upsertMyConfig.mockResolvedValue(populatedView);
      const body: UpdateAssistUserConfigDTO = { provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6' };
      await controller.patchMine(ORG_ID, user, body);
      const [, calledUserId] = svc.upsertMyConfig.mock.calls[0];
      expect(calledUserId).toBe(USER_ID);
    });
  });

  // ─── DELETE /me ─────────────────────────────────────────────────────────────

  describe('deleteMine', () => {
    it('delegates to svc.deleteMyConfig with orgId and user.sub', async () => {
      svc.deleteMyConfig.mockResolvedValue(undefined);
      await controller.deleteMine(ORG_ID, user);
      expect(svc.deleteMyConfig).toHaveBeenCalledWith(ORG_ID, USER_ID);
    });

    it('uses user.sub from token, not any param', async () => {
      svc.deleteMyConfig.mockResolvedValue(undefined);
      await controller.deleteMine(ORG_ID, user);
      const [, calledUserId] = svc.deleteMyConfig.mock.calls[0];
      expect(calledUserId).toBe(USER_ID);
    });

    it('returns void (no content)', async () => {
      svc.deleteMyConfig.mockResolvedValue(undefined);
      const result = await controller.deleteMine(ORG_ID, user);
      expect(result).toBeUndefined();
    });
  });
});
