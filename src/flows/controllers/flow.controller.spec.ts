import { NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { CreateFlowDTO, Flow, PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { FlowService } from '../services/flow.service.js';
import { FlowController } from './flow.controller.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ACTOR = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const FLOW_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const TEMPLATE_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

const USER = {
  sub: ACTOR,
  username: 'test',
  tokenVersion: 1,
  userPermissions: [],
  mustChangePassword: false,
};

function buildFlow(overrides: Partial<Flow> = {}): Flow {
  return {
    flowId: FLOW_ID,
    organizationId: ORG,
    name: 'Test Flow',
    data: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
    isActive: true,
    basedOnTemplateId: null,
    ...overrides,
  } as Flow;
}

describe('FlowController', () => {
  let controller: FlowController;
  const service = {
    create: jest.fn(),
    findForEditor: jest.fn(),
    update: jest.fn(),
    listForOrg: jest.fn(),
    disable: jest.fn(),
    enable: jest.fn(),
    deleteFlow: jest.fn(),
    getVersionInterface: jest.fn(),
    duplicate: jest.fn(),
  };

  beforeEach(async () => {
    service.create.mockReset();
    service.findForEditor.mockReset();
    service.update.mockReset();
    service.listForOrg.mockReset();
    service.disable.mockReset();
    service.enable.mockReset();
    service.deleteFlow.mockReset();
    service.getVersionInterface.mockReset();
    service.duplicate.mockReset();

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [FlowController],
      providers: [{ provide: FlowService, useValue: service }],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = moduleRef.get(FlowController);
  });

  describe('GET / (list)', () => {
    it('returns {items, nextCursor} envelope for the org via FlowService.listForOrg (XC-dos-limits-F2)', async () => {
      const envelope = { items: [{ flowId: FLOW_ID, name: 'Test Flow', organizationId: ORG }], nextCursor: null };
      service.listForOrg.mockResolvedValueOnce(envelope);

      const result = await controller.list(ORG);

      // Default call — no limit or cursor supplied.
      expect(service.listForOrg).toHaveBeenCalledWith(ORG, undefined, undefined);
      expect(result).toBe(envelope);
    });

    it('passes parsed limit and cursor to FlowService.listForOrg', async () => {
      service.listForOrg.mockResolvedValueOnce({ items: [], nextCursor: null });
      await controller.list(ORG, '50', 'abc123cursor');
      expect(service.listForOrg).toHaveBeenCalledWith(ORG, 50, 'abc123cursor');
    });
  });

  describe('POST / (create)', () => {
    it('returns the new flow and delegates to FlowService.create', async () => {
      const flow = buildFlow({ basedOnTemplateId: TEMPLATE_ID });
      service.create.mockResolvedValueOnce(flow);

      const dto: CreateFlowDTO = {
        name: 'Test Flow',
        basedOnTemplateId: TEMPLATE_ID,
      };

      const result = await controller.create(ORG, dto, USER, { user: USER });

      expect(service.create).toHaveBeenCalledWith(ORG, dto, ACTOR, false);
      expect(result).toBe(flow);
    });

    // svc-058-04
    it.each([
      ['FLOW_PUBLISH in the organization', [{ organizationId: ORG, permissions: [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_PUBLISH] }], undefined, true],
      ['FLOW_EDIT alone', [{ organizationId: ORG, permissions: [PermissionENUM.FLOW_EDIT] }], undefined, false],
      ['FLOW_PUBLISH in another organization', [{ organizationId: TEMPLATE_ID, permissions: [PermissionENUM.FLOW_PUBLISH] }], undefined, false],
      ['FLOW_PUBLISH, in the name of somebody without it', [{ organizationId: ORG, permissions: [PermissionENUM.FLOW_PUBLISH] }], { effectiveUserId: 'u', effectiveUserPermissions: [] }, false],
    ])('may publish the new flow with %s: no more than that', async (_who, userPermissions, impersonation, mayPublish) => {
      service.create.mockResolvedValueOnce(buildFlow());
      await controller.create(ORG, { name: 'x' }, USER, { user: { sub: ACTOR, userPermissions }, impersonation });
      expect(service.create).toHaveBeenCalledWith(ORG, { name: 'x' }, ACTOR, mayPublish);
    });

    it('returns the created flow when basedOnTemplateId is omitted', async () => {
      const flow = buildFlow();
      service.create.mockResolvedValueOnce(flow);

      const dto: CreateFlowDTO = { name: 'Test Flow' };

      const result = await controller.create(ORG, dto, USER, { user: USER });

      expect(service.create).toHaveBeenCalledWith(ORG, dto, ACTOR, false);
      expect(result.basedOnTemplateId).toBeNull();
    });
  });

  describe('POST /:flowId/duplicate', () => {
    it('delegates to FlowService.duplicate with org, flowId, and actor', async () => {
      const copy = buildFlow({ flowId: 'copy-id', name: 'Test Flow (1)' });
      service.duplicate.mockResolvedValueOnce(copy);

      const result = await controller.duplicate(ORG, FLOW_ID, USER);

      expect(service.duplicate).toHaveBeenCalledWith(ORG, FLOW_ID, ACTOR);
      expect(result).toBe(copy);
    });
  });

  describe('GET /:flowId (getOne)', () => {
    it('delegates to FlowService.findForEditor', async () => {
      const flow = buildFlow();
      service.findForEditor.mockResolvedValueOnce(flow);

      const result = await controller.getOne(ORG, FLOW_ID);

      expect(service.findForEditor).toHaveBeenCalledWith(ORG, FLOW_ID);
      expect(result).toBe(flow);
    });
  });

  describe('PATCH /:flowId (patch)', () => {
    it('delegates to FlowService.update with actorUserId and returns the flow from the envelope', async () => {
      const flow = buildFlow({ name: 'Updated' });
      service.update.mockResolvedValueOnce({ flow, triggerSecrets: [] });

      const result = await controller.patch(ORG, FLOW_ID, { name: 'Updated' }, USER);

      expect(service.update).toHaveBeenCalledWith(ORG, FLOW_ID, { name: 'Updated' }, ACTOR);
      expect(result).toBe(flow);
    });

    it('omits triggerSecrets from the response when none are reported', async () => {
      const flow = buildFlow();
      service.update.mockResolvedValueOnce({ flow, triggerSecrets: [] });

      const result = await controller.patch(ORG, FLOW_ID, { name: 'x' }, USER);

      expect((result as { triggerSecrets?: unknown }).triggerSecrets).toBeUndefined();
    });

    it('threads triggerSecrets array into a vertexId-keyed map on the response', async () => {
      const flow = buildFlow();
      const sec1 = 'a'.repeat(64);
      const sec2 = 'b'.repeat(64);
      const poll1 = 'c'.repeat(64);
      service.update.mockResolvedValueOnce({
        flow,
        triggerSecrets: [
          { vertexId: 'wh1', signingSecret: sec1, pollingSecret: poll1 },
          { vertexId: 'wh2', signingSecret: sec2 },
        ],
      });

      const result = (await controller.patch(ORG, FLOW_ID, { data: {} } as unknown as Parameters<typeof controller.patch>[2], USER)) as Flow & { triggerSecrets?: Record<string, { signingSecret?: string; pollingSecret?: string }> };

      expect(result.triggerSecrets).toEqual({
        wh1: { signingSecret: sec1, pollingSecret: poll1 },
        wh2: { signingSecret: sec2, pollingSecret: undefined },
      });
    });
  });

  describe('POST /:flowId/disable', () => {
    it('calls FlowService.disable with org, flowId, actor', async () => {
      const disabled = buildFlow({ isActive: false });
      service.disable.mockResolvedValueOnce(disabled);

      const result = await controller.disable(ORG, FLOW_ID, USER);

      expect(service.disable).toHaveBeenCalledWith(ORG, FLOW_ID, ACTOR);
      expect(result).toBe(disabled);
    });
  });

  describe('POST /:flowId/enable', () => {
    it('calls FlowService.enable with org, flowId, actor', async () => {
      const enabled = buildFlow({ isActive: true });
      service.enable.mockResolvedValueOnce(enabled);

      const result = await controller.enable(ORG, FLOW_ID, USER);

      expect(service.enable).toHaveBeenCalledWith(ORG, FLOW_ID, ACTOR);
      expect(result).toBe(enabled);
    });
  });

  describe('DELETE /:flowId', () => {
    it('204 on success, calls FlowService.deleteFlow', async () => {
      service.deleteFlow.mockResolvedValue(undefined);

      const result = await controller.delete(ORG, FLOW_ID, USER);

      expect(service.deleteFlow).toHaveBeenCalledWith(ORG, FLOW_ID, ACTOR);
      expect(result).toBeUndefined();
    });
  });

  // svc-18-F10: GET /:flowId/interface was missing controller-level coverage.
  describe('GET /:flowId/interface (getInterface)', () => {
    it('delegates to FlowService.getVersionInterface and returns the DTO', async () => {
      const dto = { inputs: [], outputs: [] };
      service.getVersionInterface.mockResolvedValueOnce(dto);

      const result = await controller.getInterface(ORG, FLOW_ID);

      expect(service.getVersionInterface).toHaveBeenCalledWith(ORG, FLOW_ID);
      expect(result).toBe(dto);
    });

    it('propagates NotFoundException when the flow or version is not found', async () => {
      service.getVersionInterface.mockRejectedValueOnce(new NotFoundException('Flow not found'));

      await expect(controller.getInterface(ORG, FLOW_ID)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('propagates UnprocessableEntityException (FLOW_NOT_CALLABLE) when the flow has no typed interface', async () => {
      service.getVersionInterface.mockRejectedValueOnce(new UnprocessableEntityException({ code: 'FLOW_NOT_CALLABLE', message: 'Flow has no typed interface' }));

      await expect(controller.getInterface(ORG, FLOW_ID)).rejects.toBeInstanceOf(UnprocessableEntityException);
    });
  });
});
