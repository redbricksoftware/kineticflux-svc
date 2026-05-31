import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { NotFoundException } from '@nestjs/common';
import { PermissionENUM } from '@kineticflux/shared-dto';
import type { Request as ExpressRequest } from 'express';
import { PERMISSIONS_ALL_KEY } from '../../auth/decorators/permissions.decorator.js';
import { TemplateTestRunService } from '../services/templateTestRun.service.js';
import { TemplateTestRunController } from './templateTestRun.controller.js';
import type { TemplateCaller } from '../services/template.service.js';

// ─── Fixtures ──────────────────────────────────────────────────────────────────

const ACTOR_ID = '00000000-0000-0000-0000-000000000001';
const ORG_ID = '00000000-0000-0000-0000-000000000010';
const TEMPLATE_ID = '00000000-0000-0000-0000-000000000002';
const FLOW_ID = '00000000-0000-0000-0000-000000000003';
const EPHEMERAL_FLOW_ID = '00000000-0000-0000-0000-000000000004';
const RUN_ID = '00000000-0000-0000-0000-000000000005';

type AuthedRequest = ExpressRequest & {
  user: { sub: string; userPermissions?: Array<{ organizationId: string | null; permissions: PermissionENUM[] }> };
};

function makeAuthedReq(userId = ACTOR_ID, perms: Array<{ organizationId: string | null; permissions: PermissionENUM[] }> = []): AuthedRequest {
  return { user: { sub: userId, userPermissions: perms } } as unknown as AuthedRequest;
}

const PLATFORM_ADMIN_REQ = makeAuthedReq(ACTOR_ID, [
  {
    organizationId: null,
    permissions: [PermissionENUM.PLATFORM_ADMIN, PermissionENUM.TEMPLATE_EDIT, PermissionENUM.FLOW_EXECUTE],
  },
]);

// Plain jest.Mock per method so `expect(service.x)` does not trip unbound-method.
type ServiceMock = Record<keyof TemplateTestRunService, jest.Mock>;

// ─── TemplateTestRunController unit tests ─────────────────────────────────────

describe('TemplateTestRunController', () => {
  let controller: TemplateTestRunController;
  let service: ServiceMock;
  let reflector: Reflector;

  beforeEach(async () => {
    service = {
      kickoff: jest.fn(),
      findFlowOrThrow: jest.fn(),
      deleteEphemeralFlow: jest.fn(),
      onRunTerminal: jest.fn(),
      sweepOrphans: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [TemplateTestRunController],
      providers: [{ provide: TemplateTestRunService, useValue: service }, Reflector],
    }).compile();

    controller = module.get(TemplateTestRunController);
    reflector = module.get(Reflector);
  });

  // ─── Permissions metadata ─────────────────────────────────────────────────

  describe('permissions metadata', () => {
    // Read route-decorator metadata off the prototype via an index-typed view so
    // the method reference doesn't carry `this` (avoids unbound-method).
    const proto = TemplateTestRunController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;

    it('POST test-run requires TEMPLATE_EDIT AND FLOW_EXECUTE (all)', () => {
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_ALL_KEY, proto.kickoff);
      expect(perms).toContain(PermissionENUM.TEMPLATE_EDIT);
      expect(perms).toContain(PermissionENUM.FLOW_EXECUTE);
    });

    it('DELETE :flowId/ephemeral requires TEMPLATE_EDIT AND FLOW_EXECUTE (all)', () => {
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_ALL_KEY, proto.deleteEphemeral);
      expect(perms).toContain(PermissionENUM.TEMPLATE_EDIT);
      expect(perms).toContain(PermissionENUM.FLOW_EXECUTE);
    });
  });

  // ─── kickoff() ────────────────────────────────────────────────────────────

  describe('kickoff()', () => {
    const validBody = {
      templateId: TEMPLATE_ID,
      graph: { nodes: [], edges: [] },
    };

    it('delegates to service.kickoff and returns TestRunResponseDTO', async () => {
      const response = { runId: RUN_ID, ephemeralFlowId: EPHEMERAL_FLOW_ID };
      service.kickoff.mockResolvedValue(response);

      const result = await controller.kickoff(ORG_ID, validBody, PLATFORM_ADMIN_REQ);

      expect(service.kickoff).toHaveBeenCalledWith(ORG_ID, TEMPLATE_ID, validBody.graph, expect.objectContaining({ userId: ACTOR_ID }));
      expect(result).toEqual(response);
    });

    it('propagates NotFoundException from service', async () => {
      service.kickoff.mockRejectedValue(new NotFoundException('Template not found'));
      await expect(controller.kickoff(ORG_ID, validBody, PLATFORM_ADMIN_REQ)).rejects.toThrow(NotFoundException);
    });
  });

  // ─── deleteEphemeral() ───────────────────────────────────────────────────

  describe('deleteEphemeral()', () => {
    it('calls deleteEphemeralFlow when flow.isEphemeralTestRun is true', async () => {
      service.findFlowOrThrow.mockResolvedValue({ flowId: EPHEMERAL_FLOW_ID, organizationId: ORG_ID, isEphemeralTestRun: true });
      service.deleteEphemeralFlow.mockResolvedValue(undefined);

      await controller.deleteEphemeral(ORG_ID, EPHEMERAL_FLOW_ID);

      expect(service.findFlowOrThrow).toHaveBeenCalledWith(EPHEMERAL_FLOW_ID);
      expect(service.deleteEphemeralFlow).toHaveBeenCalledWith(EPHEMERAL_FLOW_ID);
    });

    it('throws NotFoundException when flow.isEphemeralTestRun is false', async () => {
      service.findFlowOrThrow.mockResolvedValue({ flowId: FLOW_ID, organizationId: ORG_ID, isEphemeralTestRun: false });

      await expect(controller.deleteEphemeral(ORG_ID, FLOW_ID)).rejects.toThrow(NotFoundException);
      expect(service.deleteEphemeralFlow).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when flow.organizationId does not match :orgId (cross-org leak prevention)', async () => {
      const ORG_B_ID = '00000000-0000-0000-0000-000000000099';
      service.findFlowOrThrow.mockResolvedValueOnce({ flowId: EPHEMERAL_FLOW_ID, organizationId: ORG_B_ID, isEphemeralTestRun: true });

      await expect(controller.deleteEphemeral(ORG_ID, EPHEMERAL_FLOW_ID)).rejects.toThrow(NotFoundException);
      expect(service.deleteEphemeralFlow).not.toHaveBeenCalled();
    });

    it('propagates NotFoundException from service (flow not found)', async () => {
      service.findFlowOrThrow.mockRejectedValue(new NotFoundException('Flow not found'));

      await expect(controller.deleteEphemeral(ORG_ID, FLOW_ID)).rejects.toThrow(NotFoundException);
      expect(service.deleteEphemeralFlow).not.toHaveBeenCalled();
    });
  });

  // ─── buildTemplateCaller integration ──────────────────────────────────────

  describe('buildTemplateCaller (via kickoff)', () => {
    it('correctly extracts userId from req.user.sub', async () => {
      service.kickoff.mockImplementation((_orgId: string, _templateId: string, _graph: unknown, caller: TemplateCaller) => {
        expect(caller.userId).toBe(ACTOR_ID);
        return Promise.resolve({ runId: RUN_ID, ephemeralFlowId: EPHEMERAL_FLOW_ID });
      });

      await controller.kickoff(ORG_ID, { templateId: TEMPLATE_ID, graph: { nodes: [], edges: [] } }, PLATFORM_ADMIN_REQ);
    });

    it('hasPlatformPermission returns true for platform-level permission in JWT', async () => {
      service.kickoff.mockImplementation((_orgId: string, _templateId: string, _graph: unknown, caller: TemplateCaller) => {
        expect(caller.hasPlatformPermission(PermissionENUM.TEMPLATE_EDIT)).toBe(true);
        return Promise.resolve({ runId: RUN_ID, ephemeralFlowId: EPHEMERAL_FLOW_ID });
      });

      await controller.kickoff(ORG_ID, { templateId: TEMPLATE_ID, graph: { nodes: [], edges: [] } }, PLATFORM_ADMIN_REQ);
    });
  });
});
