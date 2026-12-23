import { Test, TestingModule } from '@nestjs/testing';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { COMPONENT_MANIFESTS_TOKEN } from '../../components/component.constants.js';
import { FlowService } from '../services/flow.service.js';
import { FlowVersionService } from '../services/flowVersion.service.js';
import { FlowLockService } from '../services/flowLock.service.js';
import { FlowVersionController } from './flowVersion.controller.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ACTOR = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const FLOW_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const VERSION_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

const USER = {
  sub: ACTOR,
  username: 'test',
  tokenVersion: 1,
  userPermissions: [],
  mustChangePassword: false,
};

describe('FlowVersionController.revert', () => {
  let controller: FlowVersionController;
  const flowService = {
    revert: jest.fn(),
  };

  beforeEach(async () => {
    flowService.revert.mockReset();

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [FlowVersionController],
      providers: [
        { provide: FlowService, useValue: flowService },
        { provide: FlowVersionService, useValue: {} },
        { provide: FlowLockService, useValue: {} },
        { provide: COMPONENT_MANIFESTS_TOKEN, useValue: [] },
      ],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = moduleRef.get(FlowVersionController);
  });

  // SVC-BUG-003: revert() now threads triggerSecrets (from the service's
  // triggerSync.rebuildForFlow call) the same way FlowController.patch does.

  it('omits triggerSecrets from the response when the service reports none', async () => {
    flowService.revert.mockResolvedValueOnce({
      flowId: FLOW_ID,
      publishedVersionId: VERSION_ID,
      publishedVersionNumber: 3,
      publishedAt: new Date('2026-01-01'),
      triggerSecrets: [],
    });

    const result = await controller.revert(ORG, FLOW_ID, VERSION_ID, USER);

    expect(result).toEqual({
      flowId: FLOW_ID,
      publishedVersionId: VERSION_ID,
      publishedVersionNumber: 3,
      publishedAt: new Date('2026-01-01'),
    });
    expect((result as { triggerSecrets?: unknown }).triggerSecrets).toBeUndefined();
  });

  it('threads triggerSecrets into a vertexId-keyed map when the reverted graph introduces new trigger rows', async () => {
    flowService.revert.mockResolvedValueOnce({
      flowId: FLOW_ID,
      publishedVersionId: VERSION_ID,
      publishedVersionNumber: 3,
      publishedAt: new Date('2026-01-01'),
      triggerSecrets: [
        { vertexId: 'v1', signingSecret: 'whsec_abc' },
        { vertexId: 'v2', pollingSecret: 'poll_xyz' },
      ],
    });

    const result = (await controller.revert(ORG, FLOW_ID, VERSION_ID, USER)) as { triggerSecrets?: Record<string, { signingSecret?: string; pollingSecret?: string }> };

    expect(result.triggerSecrets).toEqual({
      v1: { signingSecret: 'whsec_abc', pollingSecret: undefined },
      v2: { signingSecret: undefined, pollingSecret: 'poll_xyz' },
    });
  });

  it('calls FlowService.revert with the org/flow/version params and the acting user', async () => {
    flowService.revert.mockResolvedValueOnce({
      flowId: FLOW_ID,
      publishedVersionId: VERSION_ID,
      publishedVersionNumber: 1,
      publishedAt: new Date(),
      triggerSecrets: [],
    });

    await controller.revert(ORG, FLOW_ID, VERSION_ID, USER);

    expect(flowService.revert).toHaveBeenCalledWith(ORG, FLOW_ID, VERSION_ID, ACTOR);
  });
});
