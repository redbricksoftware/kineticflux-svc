import type { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import type { Server } from 'node:http';
import request from 'supertest';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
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

// svc-056-06: the docs called the cursor a timestamp, and one ended in a uuid column with a 500.
describe('GET versions', () => {
  const versions = { listForFlow: jest.fn().mockResolvedValue({ items: [], hasMore: false }) };
  let app: INestApplication<Server>;
  beforeAll(async () => {
    const guard = { canActivate: () => true };
    const module = await Test.createTestingModule({
      controllers: [FlowVersionController],
      providers: [FlowService, FlowVersionService, FlowLockService].map((provide) => ({ provide, useValue: provide === FlowVersionService ? versions : {} })),
    })
      .overrideGuard(AccessTokenGuard)
      .useValue(guard)
      .overrideGuard(PermissionsRESTGuard)
      .useValue(guard)
      .compile();
    app = module.createNestApplication();
    await app.init();
  });
  afterAll(() => app.close());
  const [org, flow, version] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '019b1111-1111-7111-8111-111111111111'];
  const list = (query: string): request.Test => request(app.getHttpServer()).get(`/organizations/${org}/flows/${flow}/versions${query}`);

  it('takes the id of a version as the cursor, and nothing else', async () => {
    await list('').expect(200);
    await list(`?before=${version}`).expect(200);
    expect(versions.listForFlow.mock.calls).toEqual([
      [org, flow, 50, undefined],
      [org, flow, 50, version],
    ]);
    await list('?before=2026-12-23T10:00:00.000Z').expect(400);
  });
});
