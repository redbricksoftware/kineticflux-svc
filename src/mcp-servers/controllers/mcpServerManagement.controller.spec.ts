// svc/src/mcp-servers/controllers/mcpServerManagement.controller.spec.ts
import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { McpServerModeENUM } from '@kineticflux/shared-dto/enums/mcpServer.enum';
import { McpServerFlowKindENUM } from '@kineticflux/shared-dto/enums/mcpServerFlow.enum';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { McpServerManagementService } from '../services/mcpServerManagement.service.js';
import { McpServerManagementController } from './mcpServerManagement.controller.js';

const ORG = 'org-1';
const SERVER_ID = 'server-1';
const FLOW_ID = 'flow-1';

const USER: RequestUser = {
  sub: 'user-1',
  username: 'test',
  tokenVersion: 1,
  userPermissions: [{ organizationId: ORG, permissions: [PermissionENUM.MCP_SERVER_MANAGE] }],
  mustChangePassword: false,
};

/**
 * RBAC contract for this controller (spec D §8/§15, task 9): every GET
 * requires MCP_SERVER_READ, every write (POST/PATCH/DELETE/PUT) requires
 * MCP_SERVER_MANAGE. `PermissionsRESTGuard` itself is unit-tested against
 * `evaluateUserPermissions` in `permissionsREST.guard.spec.ts` — this suite
 * (like every other controller spec in svc, e.g. `RunsController`,
 * `ConnectorInstanceController`) verifies the DECORATOR metadata that guard
 * reads, via `Reflector`, rather than re-exercising the guard's allow/deny
 * logic end-to-end. The guards are overridden below so the delegate-to-
 * service behavior of each handler can be tested independently of RBAC.
 */
describe('McpServerManagementController', () => {
  let controller: McpServerManagementController;
  const management = {
    list: jest.fn(),
    create: jest.fn(),
    findDetail: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    eligibleFlows: jest.fn(),
    assignFlow: jest.fn(),
    removeFlow: jest.fn(),
  };

  beforeEach(async () => {
    Object.values(management).forEach((fn) => fn.mockReset());

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [McpServerManagementController],
      providers: [{ provide: McpServerManagementService, useValue: management }],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = moduleRef.get(McpServerManagementController);
  });

  // ---- RBAC metadata --------------------------------------------------------

  function requiredPermissions(handlerName: keyof McpServerManagementController): PermissionENUM[] | undefined {
    const reflector = new Reflector();
    const proto = McpServerManagementController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    return reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto[handlerName]);
  }

  it('GET / (list) requires MCP_SERVER_READ', () => {
    expect(requiredPermissions('list')).toEqual([PermissionENUM.MCP_SERVER_READ]);
  });

  it('GET /:id (findOne) requires MCP_SERVER_READ', () => {
    expect(requiredPermissions('findOne')).toEqual([PermissionENUM.MCP_SERVER_READ]);
  });

  it('GET /:id/eligible-flows requires MCP_SERVER_READ', () => {
    expect(requiredPermissions('eligibleFlows')).toEqual([PermissionENUM.MCP_SERVER_READ]);
  });

  it('POST / (create) requires MCP_SERVER_MANAGE', () => {
    expect(requiredPermissions('create')).toEqual([PermissionENUM.MCP_SERVER_MANAGE]);
  });

  it('PATCH /:id (update) requires MCP_SERVER_MANAGE', () => {
    expect(requiredPermissions('update')).toEqual([PermissionENUM.MCP_SERVER_MANAGE]);
  });

  it('DELETE /:id (remove) requires MCP_SERVER_MANAGE', () => {
    expect(requiredPermissions('remove')).toEqual([PermissionENUM.MCP_SERVER_MANAGE]);
  });

  it('PUT /:id/flows/:flowId (assignFlow) requires MCP_SERVER_MANAGE', () => {
    expect(requiredPermissions('assignFlow')).toEqual([PermissionENUM.MCP_SERVER_MANAGE]);
  });

  it('DELETE /:id/flows/:flowId (removeFlow) requires MCP_SERVER_MANAGE', () => {
    expect(requiredPermissions('removeFlow')).toEqual([PermissionENUM.MCP_SERVER_MANAGE]);
  });

  it('every handler declares SOME @RequirePermissions — none silently fall through to deny-by-default or an accidental public route', () => {
    const handlers: (keyof McpServerManagementController)[] = ['list', 'create', 'findOne', 'update', 'remove', 'eligibleFlows', 'assignFlow', 'removeFlow'];
    for (const h of handlers) {
      expect(requiredPermissions(h)?.length).toBeGreaterThan(0);
    }
  });

  // ---- delegation to the service -------------------------------------------

  it('GET / delegates to McpServerManagementService.list', async () => {
    management.list.mockResolvedValueOnce([{ mcpServerId: SERVER_ID }]);
    const result = await controller.list(ORG);
    expect(management.list).toHaveBeenCalledWith(ORG);
    expect(result).toEqual([{ mcpServerId: SERVER_ID }]);
  });

  it('POST / delegates to McpServerManagementService.create with actorUserId from the token', async () => {
    management.create.mockResolvedValueOnce({ mcpServerId: SERVER_ID });
    const body = { name: 'HR Tools' };
    const result = await controller.create(ORG, body, USER);
    expect(management.create).toHaveBeenCalledWith(ORG, body, USER.sub);
    expect(result).toEqual({ mcpServerId: SERVER_ID });
  });

  it('GET /:id delegates to McpServerManagementService.findDetail', async () => {
    management.findDetail.mockResolvedValueOnce({ mcpServerId: SERVER_ID, tools: [] });
    const result = await controller.findOne(ORG, SERVER_ID);
    expect(management.findDetail).toHaveBeenCalledWith(ORG, SERVER_ID);
    expect(result).toEqual({ mcpServerId: SERVER_ID, tools: [] });
  });

  it('PATCH /:id delegates to McpServerManagementService.update with actorUserId from the token', async () => {
    management.update.mockResolvedValueOnce({ mcpServerId: SERVER_ID, name: 'Renamed' });
    const body = { name: 'Renamed' };
    const result = await controller.update(ORG, SERVER_ID, body, USER);
    expect(management.update).toHaveBeenCalledWith(ORG, SERVER_ID, body, USER.sub);
    expect(result).toEqual({ mcpServerId: SERVER_ID, name: 'Renamed' });
  });

  it('DELETE /:id delegates to McpServerManagementService.delete with actorUserId from the token', async () => {
    await controller.remove(ORG, SERVER_ID, USER);
    expect(management.delete).toHaveBeenCalledWith(ORG, SERVER_ID, USER.sub);
  });

  it('GET /:id/eligible-flows delegates to McpServerManagementService.eligibleFlows', async () => {
    management.eligibleFlows.mockResolvedValueOnce([{ flowId: FLOW_ID, flowName: 'f', eligible: true }]);
    const result = await controller.eligibleFlows(ORG, SERVER_ID);
    expect(management.eligibleFlows).toHaveBeenCalledWith(ORG, SERVER_ID);
    expect(result).toEqual([{ flowId: FLOW_ID, flowName: 'f', eligible: true }]);
  });

  it('PUT /:id/flows/:flowId delegates to McpServerManagementService.assignFlow with actorUserId from the token', async () => {
    management.assignFlow.mockResolvedValueOnce({ kind: McpServerFlowKindENUM.INCLUDE, toolName: null, toolDescription: null, enabled: true });
    const body = { kind: McpServerFlowKindENUM.INCLUDE };
    const result = await controller.assignFlow(ORG, SERVER_ID, FLOW_ID, body, USER);
    expect(management.assignFlow).toHaveBeenCalledWith(ORG, SERVER_ID, FLOW_ID, body, USER.sub);
    expect(result).toEqual({ kind: McpServerFlowKindENUM.INCLUDE, toolName: null, toolDescription: null, enabled: true });
  });

  it('DELETE /:id/flows/:flowId delegates to McpServerManagementService.removeFlow with actorUserId from the token', async () => {
    await controller.removeFlow(ORG, SERVER_ID, FLOW_ID, USER);
    expect(management.removeFlow).toHaveBeenCalledWith(ORG, SERVER_ID, FLOW_ID, USER.sub);
  });

  // Sanity: McpServerModeENUM import stays alive as documentation of the DTO
  // shape controller handlers pass through untouched (no transformation).
  it('does not mutate the mode enum value passed through to update()', async () => {
    management.update.mockResolvedValueOnce({ mcpServerId: SERVER_ID, mode: McpServerModeENUM.ALL_EXCEPT });
    const result = await controller.update(ORG, SERVER_ID, { mode: McpServerModeENUM.ALL_EXCEPT }, USER);
    expect(result).toMatchObject({ mode: McpServerModeENUM.ALL_EXCEPT });
  });
});
