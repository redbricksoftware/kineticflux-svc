import { ConflictException } from '@nestjs/common';
import { NodeTypeENUM, PermissionENUM } from '@kineticflux/shared-dto';
import type { Request } from 'express';
import { SecretRefController } from './secretRef.controller.js';
import { SecretRefService } from '../services/secretRef.service.js';
import { DependencyGraphService } from '../../dependency-graph/services/dependencyGraph.service.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';

const ORG_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ORG_B = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const SECRET_REF_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

const MOCK_REQ = { ip: '127.0.0.1' } as unknown as Request;

function makeUser(overrides: Partial<RequestUser> = {}): RequestUser {
  return {
    sub: 'user-1',
    username: 'test@example.com',
    tokenVersion: 1,
    userPermissions: [],
    mustChangePassword: false,
    ...overrides,
  };
}

const INBOUND_EDGES = [
  {
    sourceId: 'flow-1',
    sourceLocation: { vertexId: 'v1', componentName: 'HTTP Request', componentVersion: 1, inputName: 'secretRefId' },
  },
];

function build() {
  const service = {
    list: jest.fn().mockResolvedValue([]),
    create: jest.fn(),
    softDelete: jest.fn(),
    setValue: jest.fn<Promise<unknown>, Parameters<SecretRefService['setValue']>>().mockResolvedValue({ secretRefId: SECRET_REF_ID }),
    assertMayChange: jest.fn().mockResolvedValue(undefined),
  };

  const dependencyGraph = {
    findInboundEdgesFresh: jest.fn().mockResolvedValue([]),
  };

  const ctrl = new SecretRefController(service as unknown as SecretRefService, dependencyGraph as unknown as DependencyGraphService);
  return { ctrl, service, dependencyGraph };
}

describe('SecretRefController', () => {
  // ─── delete ──────────────────────────────────────────────────────────────
  describe('DELETE /:secretRefId', () => {
    it('deletes nothing that the caller may not change', async () => {
      const { ctrl, service } = build();
      service.assertMayChange.mockRejectedValue(new Error('no'));
      await expect(ctrl.remove(ORG_A, SECRET_REF_ID, 'true', makeUser(), MOCK_REQ, makeUser())).rejects.toThrow('no');
      expect(service.softDelete).not.toHaveBeenCalled();
    });

    it('throws DEPENDENT_FLOWS_EXIST when inbound edges exist and no force', async () => {
      const { ctrl, dependencyGraph } = build();
      jest.spyOn(dependencyGraph, 'findInboundEdgesFresh').mockResolvedValue(INBOUND_EDGES);

      const user = makeUser({
        userPermissions: [{ organizationId: ORG_A, permissions: [PermissionENUM.SECRET_MANAGE] }],
      });

      await expect(ctrl.remove(ORG_A, SECRET_REF_ID, undefined, user, MOCK_REQ, user)).rejects.toThrow(ConflictException);

      let thrown: ConflictException | undefined;
      try {
        await ctrl.remove(ORG_A, SECRET_REF_ID, undefined, user, MOCK_REQ, user);
      } catch (err) {
        thrown = err as ConflictException;
      }
      expect(thrown?.getResponse()).toMatchObject({
        code: 'DEPENDENT_FLOWS_EXIST',
        dependentFlows: [{ flowId: 'flow-1', vertexId: 'v1', componentName: 'HTTP Request', inputName: 'secretRefId' }],
      });
    });

    it('bypasses the guard with ?force=true if user has ORG_DEPENDENCY_GRAPH_ADMIN (platform-level OR same-org)', async () => {
      const { ctrl, service, dependencyGraph } = build();
      jest.spyOn(dependencyGraph, 'findInboundEdgesFresh').mockResolvedValue(INBOUND_EDGES);
      jest.spyOn(service, 'softDelete').mockResolvedValue({ hardDeleted: false });

      // Platform-level (organizationId: null)
      const platformAdmin = makeUser({
        userPermissions: [{ organizationId: null, permissions: [PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN] }],
      });
      await expect(ctrl.remove(ORG_A, SECRET_REF_ID, 'true', platformAdmin, MOCK_REQ, platformAdmin)).resolves.toEqual({ hardDeleted: false });

      // Same-org scoped admin
      const sameOrgAdmin = makeUser({
        userPermissions: [{ organizationId: ORG_A, permissions: [PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN] }],
      });
      await expect(ctrl.remove(ORG_A, SECRET_REF_ID, 'true', sameOrgAdmin, MOCK_REQ, sameOrgAdmin)).resolves.toEqual({ hardDeleted: false });
    });

    it('rejects ?force=true when user has ORG_DEPENDENCY_GRAPH_ADMIN only for a DIFFERENT org', async () => {
      const { ctrl, dependencyGraph } = build();
      jest.spyOn(dependencyGraph, 'findInboundEdgesFresh').mockResolvedValue(INBOUND_EDGES);

      const wrongOrgAdmin = makeUser({
        userPermissions: [{ organizationId: ORG_B, permissions: [PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN] }],
      });

      await expect(ctrl.remove(ORG_A, SECRET_REF_ID, 'true', wrongOrgAdmin, MOCK_REQ, wrongOrgAdmin)).rejects.toThrow(ConflictException);
    });

    it('during impersonation the rights of the target count, and the administrator is recorded (svc-1003-02)', async () => {
      const { ctrl, service, dependencyGraph } = build();
      const { ORG_DEPENDENCY_GRAPH_ADMIN, CONNECTOR_MANAGE } = PermissionENUM;
      const staff = makeUser({ sub: 'staff', userPermissions: [{ organizationId: null, permissions: [ORG_DEPENDENCY_GRAPH_ADMIN, CONNECTOR_MANAGE] }] });
      const target = makeUser({ sub: 'target', userPermissions: [{ organizationId: ORG_A, permissions: [PermissionENUM.SECRET_MANAGE] }] });
      dependencyGraph.findInboundEdgesFresh.mockResolvedValue(INBOUND_EDGES);
      await expect(ctrl.remove(ORG_A, SECRET_REF_ID, 'true', staff, MOCK_REQ, target)).rejects.toThrow(ConflictException);

      await ctrl.setValue(ORG_A, SECRET_REF_ID, { value: 'new' }, staff, MOCK_REQ, target);
      const caller = service.setValue.mock.calls[0][3];
      expect([caller.userId, caller.may(CONNECTOR_MANAGE)]).toEqual(['staff', false]);
    });

    it('proceeds normally when no inbound edges', async () => {
      const { ctrl, service, dependencyGraph } = build();
      jest.spyOn(dependencyGraph, 'findInboundEdgesFresh').mockResolvedValue([]);
      jest.spyOn(service, 'softDelete').mockResolvedValue({ hardDeleted: true });

      const user = makeUser({
        userPermissions: [{ organizationId: ORG_A, permissions: [PermissionENUM.SECRET_MANAGE] }],
      });

      const result = await ctrl.remove(ORG_A, SECRET_REF_ID, undefined, user, MOCK_REQ, user);

      expect(service.softDelete).toHaveBeenCalledWith(ORG_A, SECRET_REF_ID, 'user-1', '127.0.0.1', expect.objectContaining({ userId: 'user-1' }));
      expect(result).toEqual({ hardDeleted: true });
    });
  });

  // ─── dependents ──────────────────────────────────────────────────────────
  describe('GET /:secretRefId/dependents', () => {
    it('maps inbound edges to DependentFlowDTO[]', async () => {
      const { ctrl, dependencyGraph } = build();
      const edges = [
        {
          sourceId: 'flow-1',
          sourceLocation: { vertexId: 'v1', inputName: 'secretRefId', componentName: 'HTTP Request', componentVersion: 1 },
        },
      ];
      jest.spyOn(dependencyGraph, 'findInboundEdgesFresh').mockResolvedValue(edges);

      const out = await ctrl.dependents(ORG_A, SECRET_REF_ID);

      expect(dependencyGraph.findInboundEdgesFresh).toHaveBeenCalledWith({
        organizationId: ORG_A,
        targetType: NodeTypeENUM.SECRET_REF,
        targetId: SECRET_REF_ID,
        refreshIfOlderThanMs: 5 * 60 * 1000,
      });
      expect(out).toEqual([{ flowId: 'flow-1', vertexId: 'v1', componentName: 'HTTP Request', inputName: 'secretRefId' }]);
    });

    it('returns empty array when no inbound edges exist', async () => {
      const { ctrl, dependencyGraph } = build();
      jest.spyOn(dependencyGraph, 'findInboundEdgesFresh').mockResolvedValue([]);

      const out = await ctrl.dependents(ORG_A, SECRET_REF_ID);

      expect(out).toEqual([]);
    });
  });

  describe('PUT /:secretRefId/value', () => {
    const { SECRET_MANAGE, CONNECTOR_MANAGE } = PermissionENUM;
    it.each([
      ['without the right', false, false, [{ organizationId: ORG_A, permissions: [SECRET_MANAGE] }]],
      ['with that right in another organization', false, false, [{ organizationId: ORG_B, permissions: [CONNECTOR_MANAGE] }]],
      ['with that right', true, false, [{ organizationId: ORG_A, permissions: [SECRET_MANAGE, CONNECTOR_MANAGE] }]],
      ['with that right everywhere', true, true, [{ organizationId: null, permissions: [CONNECTOR_MANAGE] }]],
    ])('tells the service who is asking: %s', async (_label, here, everywhere, userPermissions) => {
      const { ctrl, service } = build();
      await ctrl.setValue(ORG_A, SECRET_REF_ID, { value: 'new' }, makeUser({ userPermissions }), MOCK_REQ, makeUser({ userPermissions }));
      expect(service.setValue).toHaveBeenCalledWith(ORG_A, SECRET_REF_ID, 'new', { userId: 'user-1', may: expect.any(Function) as unknown, ipAddress: '127.0.0.1' });
      const { may } = service.setValue.mock.calls[0][3];
      expect([may(CONNECTOR_MANAGE), may(CONNECTOR_MANAGE, true)]).toEqual([here, everywhere]);
    });
  });
});
