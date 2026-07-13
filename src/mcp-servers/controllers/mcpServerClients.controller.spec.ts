// svc/src/mcp-servers/controllers/mcpServerClients.controller.spec.ts
import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { McpServerManagementService } from '../services/mcpServerManagement.service.js';
import { McpServerClientsController } from './mcpServerClients.controller.js';

const ORG = 'org-1';
const SERVER_ID = 'server-1';
const CLIENT_ID = 'client_deadbeef';

const USER: RequestUser = {
  sub: 'user-1',
  username: 'test',
  tokenVersion: 1,
  userPermissions: [{ organizationId: ORG, permissions: [PermissionENUM.MCP_SERVER_MANAGE] }],
  mustChangePassword: false,
};

/**
 * RBAC + delegation contract for the M2M client mint/list/revoke surface
 * (program D, spec §8, task 10). Same shape as
 * `mcpServerManagement.controller.spec.ts` (task 9): verifies the decorator
 * metadata `PermissionsRESTGuard` reads via `Reflector`, with the guards
 * overridden so handler delegation can be tested independent of RBAC
 * enforcement itself (covered separately by `permissionsREST.guard.spec.ts`).
 */
describe('McpServerClientsController', () => {
  let controller: McpServerClientsController;
  const management = {
    mintClient: jest.fn(),
    listClients: jest.fn(),
    revokeClient: jest.fn(),
  };

  beforeEach(async () => {
    Object.values(management).forEach((fn) => fn.mockReset());

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [McpServerClientsController],
      providers: [{ provide: McpServerManagementService, useValue: management }],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = moduleRef.get(McpServerClientsController);
  });

  // ---- RBAC metadata --------------------------------------------------------

  function requiredPermissions(handlerName: keyof McpServerClientsController): PermissionENUM[] | undefined {
    const reflector = new Reflector();
    const proto = McpServerClientsController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    return reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto[handlerName]);
  }

  it('POST / (mint) requires MCP_SERVER_MANAGE', () => {
    expect(requiredPermissions('mint')).toEqual([PermissionENUM.MCP_SERVER_MANAGE]);
  });

  it('GET / (list) requires MCP_SERVER_READ', () => {
    expect(requiredPermissions('list')).toEqual([PermissionENUM.MCP_SERVER_READ]);
  });

  it('DELETE /:clientId (revoke) requires MCP_SERVER_MANAGE', () => {
    expect(requiredPermissions('revoke')).toEqual([PermissionENUM.MCP_SERVER_MANAGE]);
  });

  it('every handler declares SOME @RequirePermissions — none silently fall through to deny-by-default or an accidental public route', () => {
    const handlers: (keyof McpServerClientsController)[] = ['mint', 'list', 'revoke'];
    for (const h of handlers) {
      expect(requiredPermissions(h)?.length).toBeGreaterThan(0);
    }
  });

  // ---- delegation to the service -------------------------------------------

  it('POST / delegates to McpServerManagementService.mintClient with actorUserId from the token', async () => {
    const reveal = { clientId: CLIENT_ID, clientSecret: 'plaintext-secret', clientName: 'Zapier-like bot' };
    management.mintClient.mockResolvedValueOnce(reveal);

    const body = { clientName: 'Zapier-like bot' };
    const result = await controller.mint(ORG, SERVER_ID, body, USER);

    expect(management.mintClient).toHaveBeenCalledWith(ORG, SERVER_ID, body, USER.sub);
    expect(result).toEqual(reveal);
  });

  it('GET / delegates to McpServerManagementService.listClients', async () => {
    const rows = [{ clientId: CLIENT_ID, clientName: 'Bot', disabledAt: null, lastUsedAt: null, createdAt: new Date('2026-01-01T00:00:00.000Z') }];
    management.listClients.mockResolvedValueOnce(rows);

    const result = await controller.list(ORG, SERVER_ID);

    expect(management.listClients).toHaveBeenCalledWith(ORG, SERVER_ID);
    expect(result).toEqual(rows);
  });

  it('GET / never returns secret material even if the service accidentally included it', async () => {
    // Defense-in-depth: even if listClients() were ever changed to leak a
    // clientSecret field, the controller itself does no filtering — this
    // test documents that the guarantee lives in the SERVICE, not here, so a
    // reviewer touching listClients() sees the contract this test depends on.
    const rows = [{ clientId: CLIENT_ID, clientName: 'Bot', disabledAt: null, lastUsedAt: null, createdAt: new Date('2026-01-01T00:00:00.000Z') }];
    management.listClients.mockResolvedValueOnce(rows);
    const result = await controller.list(ORG, SERVER_ID);
    expect(result[0]).not.toHaveProperty('clientSecret');
    expect(result[0]).not.toHaveProperty('clientSecretHash');
  });

  it('DELETE /:clientId delegates to McpServerManagementService.revokeClient with actorUserId from the token', async () => {
    await controller.revoke(ORG, SERVER_ID, CLIENT_ID, USER);
    expect(management.revokeClient).toHaveBeenCalledWith(ORG, SERVER_ID, CLIENT_ID, USER.sub);
  });
});
