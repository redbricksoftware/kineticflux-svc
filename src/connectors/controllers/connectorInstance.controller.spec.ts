import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ConnectorInstance, ConnectorInstanceUsageDTO, CreateConnectorInstanceDTO, FlowDependencyEdge, NodeTypeENUM, PermissionENUM, UpdateConnectorInstanceDTO } from '@kineticflux/shared-dto';
import { ConnectorEnvironmentENUM, ConnectorStatusENUM, CredentialTestStatusENUM } from '@kineticflux/shared-dto';
import { ConnectorInstanceController } from './connectorInstance.controller.js';
import { ConnectorInstanceService } from '../services/connectorInstance.service.js';
import { DependencyGraphService } from '../../dependency-graph/services/dependencyGraph.service.js';
import type { ActingRequest } from '../../auth/services/permission-evaluator.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';

type MockedInstanceService = {
  listForOrg: jest.Mock;
  findById: jest.Mock;
  findJustWritten: jest.Mock;
  create: jest.Mock;
  update: jest.Mock;
  delete: jest.Mock;
  listUsage: jest.Mock;
  previewTest: jest.Mock;
  testInstance: jest.Mock;
};

type MockedDependencyGraph = {
  findInboundEdgesFresh: jest.Mock;
};

const ORG_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const INSTANCE_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const INSTANCE_ID_2 = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
const FLOW_ID = 'f1f1f1f1-f1f1-f1f1-f1f1-f1f1f1f1f1f1';
const USER_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

function buildInstance(): ConnectorInstance {
  // Minimal partial-entity stub for the controller's pass-through mapping;
  // only the fields exercised by toRowDTO + the assertions are populated.
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: ORG_A,
    connectorId: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
    name: 'Production ADP',
    secretRefId: null,
    enabled: true,
    lastUsedAt: null,
    metadata: null,
    standardFields: {},
    connector: {
      vendor: 'adp',
      displayName: 'ADP',
      icon: null,
      status: ConnectorStatusENUM.GA,
      allowedAuthTypes: [],
    },
  } as unknown as ConnectorInstance;
}

function buildUsageDTO(connectorInstanceId = INSTANCE_ID, flows: ConnectorInstanceUsageDTO['flows'] = []): ConnectorInstanceUsageDTO {
  const dto = new ConnectorInstanceUsageDTO();
  dto.connectorInstanceId = connectorInstanceId;
  dto.flowCount = flows.length;
  dto.flows = flows;
  return dto;
}

// Minimal inbound-edge stub: only sourceId + sourceLocation are read by the
// controller's dependents() / delete-guard mapping.
function buildEdge(sourceId: string, sourceLocation: FlowDependencyEdge['sourceLocation']): FlowDependencyEdge {
  return { sourceId, sourceLocation } as unknown as FlowDependencyEdge;
}

function build() {
  const instanceService: MockedInstanceService = {
    listForOrg: jest.fn().mockResolvedValue([buildInstance()]),
    findById: jest.fn().mockRejectedValue(new NotFoundException()), // the replica is behind
    findJustWritten: jest.fn().mockResolvedValue(buildInstance()),
    create: jest.fn().mockResolvedValue(buildInstance()),
    update: jest.fn().mockResolvedValue(buildInstance()),
    delete: jest.fn().mockResolvedValue(undefined),
    listUsage: jest.fn().mockResolvedValue([buildUsageDTO()]),
    previewTest: jest.fn().mockResolvedValue({ ok: true }),
    testInstance: jest.fn().mockResolvedValue({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 10 }),
  };

  const dependencyGraph: MockedDependencyGraph = {
    findInboundEdgesFresh: jest.fn().mockResolvedValue([]),
  };

  const ctrl = new ConnectorInstanceController(instanceService as unknown as ConnectorInstanceService, dependencyGraph as unknown as DependencyGraphService);
  const mockUser: RequestUser = {
    sub: USER_ID,
    username: 'tester',
    tokenVersion: 0,
    userPermissions: [{ organizationId: ORG_A, permissions: [PermissionENUM.CONNECTOR_MANAGE] }],
    mustChangePassword: false,
  };
  return { ctrl, instanceService, dependencyGraph, mockUser };
}

const requestOf = (user: RequestUser, impersonation: ActingRequest['impersonation'] = null): ActingRequest => ({ user, impersonation });

describe('ConnectorInstanceController', () => {
  describe('svc-994-04: whether the caller may link a secret', () => {
    const holds = (organizationId: string | null, ...permissions: PermissionENUM[]) => ({ organizationId, permissions });
    const { CONNECTOR_MANAGE, SECRET_MANAGE } = PermissionENUM;

    it.each([
      ['in this organization', [holds(ORG_A, CONNECTOR_MANAGE, SECRET_MANAGE)], true],
      ['in every one', [holds(null, SECRET_MANAGE), holds(ORG_A, CONNECTOR_MANAGE)], true],
      ['in another one', [holds(INSTANCE_ID_2, SECRET_MANAGE), holds(ORG_A, CONNECTOR_MANAGE)], false],
    ])('SECRET_MANAGE %s', async (_name, userPermissions, managesSecrets) => {
      const { ctrl, instanceService, mockUser } = build();
      const user = { ...mockUser, userPermissions };
      const dto = { secretRefId: INSTANCE_ID_2 };
      await ctrl.create(ORG_A, dto as CreateConnectorInstanceDTO, user, requestOf(user));
      expect(instanceService.create).toHaveBeenCalledWith(ORG_A, dto, USER_ID, { managesSecrets });
      await ctrl.update(ORG_A, INSTANCE_ID, dto, user, requestOf(user));
      expect(instanceService.update).toHaveBeenLastCalledWith(ORG_A, INSTANCE_ID, dto, USER_ID, { managesSecrets });
      await ctrl.patchByVendor(ORG_A, 'adp', INSTANCE_ID, dto, user, requestOf(user));
      expect(instanceService.update).toHaveBeenLastCalledWith(ORG_A, INSTANCE_ID, dto, USER_ID, { managesSecrets });
    });

    it('counts what the person holds that an administrator acts as', async () => {
      const { ctrl, instanceService, mockUser } = build();
      const administrator = { ...mockUser, userPermissions: [holds(null, SECRET_MANAGE)] };
      const request = requestOf(administrator, { effectiveUserId: 'target', effectiveUserPermissions: [holds(ORG_A, CONNECTOR_MANAGE)] });
      await ctrl.update(ORG_A, INSTANCE_ID, { secretRefId: INSTANCE_ID_2 }, administrator, request);
      expect(instanceService.update).toHaveBeenCalledWith(ORG_A, INSTANCE_ID, { secretRefId: INSTANCE_ID_2 }, USER_ID, { managesSecrets: false });
    });
  });

  describe('list', () => {
    it('delegates to instanceService.listForOrg with the org id', async () => {
      const { ctrl, instanceService } = build();
      await ctrl.list(ORG_A);
      expect(instanceService.listForOrg).toHaveBeenCalledWith(ORG_A);
    });
  });

  describe('findOne', () => {
    it('delegates to instanceService.findById', async () => {
      const { ctrl, instanceService } = build();
      instanceService.findById.mockResolvedValue(buildInstance());
      await ctrl.findOne(ORG_A, INSTANCE_ID);
      expect(instanceService.findById).toHaveBeenCalledWith(ORG_A, INSTANCE_ID);
    });

    it('propagates NotFoundException', async () => {
      const { ctrl, instanceService } = build();
      instanceService.findById.mockRejectedValue(new NotFoundException());
      await expect(ctrl.findOne(ORG_A, INSTANCE_ID)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('previewTest', () => {
    it('delegates to instanceService.previewTest with the orgId and body', async () => {
      const { ctrl, instanceService } = build();
      const dto = { connectorId: 'dddddddd-dddd-dddd-dddd-dddddddddddd', credsJson: { accessKeyId: 'AKIA', secretAccessKey: 's' } };
      await ctrl.previewTest(ORG_A, dto);
      expect(instanceService.previewTest).toHaveBeenCalledWith(ORG_A, dto);
    });

    it('returns the {ok, message} envelope from the service unchanged', async () => {
      const { ctrl, instanceService } = build();
      instanceService.previewTest.mockResolvedValue({ ok: false, message: 'HeadBucket failed' });
      const result = await ctrl.previewTest(ORG_A, { connectorId: 'dddddddd-dddd-dddd-dddd-dddddddddddd' });
      expect(result).toEqual({ ok: false, message: 'HeadBucket failed' });
    });

    it('declares a 5/min/IP throttle so previewTest cannot be turned into a generic port-scanner via the SFTP/S3 host fields', () => {
      // @nestjs/throttler stores limit + ttl under per-named-throttler keys:
      // `THROTTLER:LIMIT${name}` and `THROTTLER:TTL${name}` (name === 'default'
      // for the global throttler we ship with).
      const proto = ConnectorInstanceController.prototype as unknown as Record<string, unknown>;
      const previewTestHandler = proto.previewTest as object;
      const limit = Reflect.getMetadata('THROTTLER:LIMITdefault', previewTestHandler) as number;
      const ttl = Reflect.getMetadata('THROTTLER:TTLdefault', previewTestHandler) as number;
      expect(limit).toBe(5);
      expect(ttl).toBe(60_000);
    });
  });

  describe('create', () => {
    it('delegates to instanceService.create with the org id and actor', async () => {
      const { ctrl, instanceService, mockUser } = build();
      const dto: CreateConnectorInstanceDTO = { connectorId: 'dddddddd-dddd-dddd-dddd-dddddddddddd', name: 'New ADP', environment: ConnectorEnvironmentENUM.PRODUCTION };
      await ctrl.create(ORG_A, dto, mockUser, requestOf(mockUser));
      expect(instanceService.create).toHaveBeenCalledWith(ORG_A, dto, USER_ID, { managesSecrets: false });
    });
  });

  describe('update', () => {
    it('delegates to instanceService.update with correct args', async () => {
      const { ctrl, instanceService, mockUser } = build();
      const dto: UpdateConnectorInstanceDTO = { enabled: false };
      await ctrl.update(ORG_A, INSTANCE_ID, dto, mockUser, requestOf(mockUser));
      expect(instanceService.update).toHaveBeenCalledWith(ORG_A, INSTANCE_ID, dto, USER_ID, { managesSecrets: false });
    });
  });

  describe('delete', () => {
    it('delegates to instanceService.delete when no inbound edges', async () => {
      const { ctrl, instanceService, dependencyGraph, mockUser } = build();
      dependencyGraph.findInboundEdgesFresh.mockResolvedValue([]);
      await ctrl.delete(ORG_A, INSTANCE_ID, undefined, mockUser, mockUser);
      expect(instanceService.delete).toHaveBeenCalledWith(ORG_A, INSTANCE_ID, USER_ID, false);
    });

    it('propagates ConflictException from instanceService.delete (task 1.4 usage safety)', async () => {
      const { ctrl, instanceService, dependencyGraph, mockUser } = build();
      dependencyGraph.findInboundEdgesFresh.mockResolvedValue([]);
      instanceService.delete.mockRejectedValue(new ConflictException({ code: 'CONNECTOR_INSTANCE_IN_USE', message: '1 flow(s)', flows: [] }));
      await expect(ctrl.delete(ORG_A, INSTANCE_ID, undefined, mockUser, mockUser)).rejects.toBeInstanceOf(ConflictException);
    });

    it('throws ConflictException with DEPENDENT_FLOWS_EXIST when inbound edges exist and no force', async () => {
      const { ctrl, instanceService, dependencyGraph, mockUser } = build();
      dependencyGraph.findInboundEdgesFresh.mockResolvedValue([buildEdge('flow-1', { vertexId: 'v1', inputName: 'connectorInstanceId', componentName: 'Slack', componentVersion: 1 })]);
      await expect(ctrl.delete(ORG_A, INSTANCE_ID, undefined, mockUser, mockUser)).rejects.toThrow(ConflictException);
      expect(instanceService.delete).not.toHaveBeenCalled();
    });

    it('bypasses the guard with ?force=true if user has ORG_DEPENDENCY_GRAPH_ADMIN', async () => {
      const { ctrl, instanceService, dependencyGraph } = build();
      dependencyGraph.findInboundEdgesFresh.mockResolvedValue([buildEdge('flow-1', { vertexId: 'v1', inputName: 'connectorInstanceId', componentName: 'Slack', componentVersion: 1 })]);
      const adminUser: RequestUser = {
        sub: USER_ID,
        username: 'admin',
        tokenVersion: 0,
        userPermissions: [{ organizationId: null, permissions: [PermissionENUM.CONNECTOR_MANAGE, PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN] }],
        mustChangePassword: false,
      };
      instanceService.delete = jest.fn().mockResolvedValue(undefined);
      await ctrl.delete(ORG_A, INSTANCE_ID, 'true', adminUser, adminUser);
      expect(instanceService.delete).toHaveBeenCalledWith(ORG_A, INSTANCE_ID, USER_ID, true);
    });

    it.each([
      ['with the permission', [PermissionENUM.CONNECTOR_MANAGE, PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN], true],
      ['without the permission', [PermissionENUM.CONNECTOR_MANAGE], false],
    ])('svc-034-01: ?force=true reaches the service when only a draft uses the instance (%s)', async (_name, permissions, forced) => {
      const { ctrl, instanceService, dependencyGraph, mockUser } = build();
      dependencyGraph.findInboundEdgesFresh.mockResolvedValue([]);
      const user = { ...mockUser, userPermissions: [{ organizationId: ORG_A, permissions }] };
      await ctrl.delete(ORG_A, INSTANCE_ID, 'true', user, user);
      expect(instanceService.delete).toHaveBeenCalledWith(ORG_A, INSTANCE_ID, USER_ID, forced);
    });

    it('does NOT bypass the guard with ?force=true if user lacks ORG_DEPENDENCY_GRAPH_ADMIN', async () => {
      const { ctrl, instanceService, dependencyGraph, mockUser } = build();
      dependencyGraph.findInboundEdgesFresh.mockResolvedValue([buildEdge('flow-1', { vertexId: 'v1', inputName: 'connectorInstanceId', componentName: 'Slack', componentVersion: 1 })]);
      await expect(ctrl.delete(ORG_A, INSTANCE_ID, 'true', mockUser, mockUser)).rejects.toThrow(ConflictException);
      expect(instanceService.delete).not.toHaveBeenCalled();
    });

    it('during impersonation ?force=true needs the right of the target (svc-1003-02)', async () => {
      const { ctrl, instanceService, dependencyGraph, mockUser } = build();
      dependencyGraph.findInboundEdgesFresh.mockResolvedValue([]);
      const staff = { ...mockUser, userPermissions: [{ organizationId: null, permissions: [PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN] }] };
      await ctrl.delete(ORG_A, INSTANCE_ID, 'true', staff, { sub: 'target', userPermissions: [{ organizationId: ORG_A, permissions: [PermissionENUM.CONNECTOR_MANAGE] }] });
      expect(instanceService.delete).toHaveBeenCalledWith(ORG_A, INSTANCE_ID, staff.sub, false);
    });

    it('rejects ?force=true when user has ORG_DEPENDENCY_GRAPH_ADMIN only for a DIFFERENT org', async () => {
      const { ctrl, instanceService, dependencyGraph } = build();
      dependencyGraph.findInboundEdgesFresh.mockResolvedValue([buildEdge('flow-1', { vertexId: 'v1', inputName: 'connectorInstanceId', componentName: 'Slack', componentVersion: 1 })]);
      const user: RequestUser = {
        sub: 'u1',
        username: 'u1',
        tokenVersion: 0,
        userPermissions: [
          { organizationId: ORG_A, permissions: [PermissionENUM.CONNECTOR_MANAGE] },
          // Admin permission is for a DIFFERENT org — must NOT satisfy the org-scoped check
          { organizationId: 'org-other', permissions: [PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN] },
        ],
        mustChangePassword: false,
      };
      await expect(ctrl.delete(ORG_A, INSTANCE_ID, 'true', user, user)).rejects.toThrow(ConflictException);
      expect(instanceService.delete).not.toHaveBeenCalled();
    });
  });

  describe('PATCH :vendor/instances/:instanceId', () => {
    it('delegates to instanceService.update with (orgId, instanceId, body, userId)', async () => {
      const { ctrl, instanceService, mockUser } = build();
      const updated = { ...buildInstance(), name: 'New' };
      instanceService.update.mockResolvedValue(updated);
      instanceService.findJustWritten.mockResolvedValue(updated);
      const result = await ctrl.patchByVendor(ORG_A, 'adp', INSTANCE_ID, { name: 'New' }, mockUser, requestOf(mockUser));
      expect(instanceService.update).toHaveBeenCalledWith(ORG_A, INSTANCE_ID, { name: 'New' }, USER_ID, { managesSecrets: false });
      expect(result.name).toBe('New');
    });
  });

  // ─── listUsage ───────────────────────────────────────────────────────────
  describe('listUsage', () => {
    it('delegates to instanceService.listUsage with orgId and no ids when query param is omitted', async () => {
      const { ctrl, instanceService } = build();
      await ctrl.listUsage(ORG_A);
      expect(instanceService.listUsage).toHaveBeenCalledWith(ORG_A, undefined);
    });

    it('parses comma-separated ids query param and passes as array', async () => {
      const { ctrl, instanceService } = build();
      await ctrl.listUsage(ORG_A, `${INSTANCE_ID},${INSTANCE_ID_2}`);
      expect(instanceService.listUsage).toHaveBeenCalledWith(ORG_A, [INSTANCE_ID, INSTANCE_ID_2]);
    });

    it('returns the shape from instanceService.listUsage — 200 with ConnectorInstanceUsageDTO[]', async () => {
      const { ctrl, instanceService } = build();
      const usageWithFlow = buildUsageDTO(INSTANCE_ID, [{ flowId: FLOW_ID, flowName: 'My Flow', vertexNames: ['S3 Upload'] }]);
      instanceService.listUsage.mockResolvedValue([usageWithFlow]);
      const result = await ctrl.listUsage(ORG_A);
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        connectorInstanceId: INSTANCE_ID,
        flowCount: 1,
        flows: [{ flowId: FLOW_ID, flowName: 'My Flow', vertexNames: ['S3 Upload'] }],
      });
    });

    it('filters out empty strings from the ids param (e.g. trailing comma)', async () => {
      const { ctrl, instanceService } = build();
      await ctrl.listUsage(ORG_A, `${INSTANCE_ID},`);
      expect(instanceService.listUsage).toHaveBeenCalledWith(ORG_A, [INSTANCE_ID]);
    });

    // CONNECTORINS-1-7: the ids reach an `In(...)` predicate and a `$2::uuid[]`
    // cast against a uuid column, so a non-UUID value fails inside Postgres as
    // 22P02 and surfaces as a 500 instead of a validation 400.
    it('rejects a non-UUID id with a 400 instead of letting Postgres 22P02 become a 500', async () => {
      const { ctrl, instanceService } = build();
      await expect(ctrl.listUsage(ORG_A, `${INSTANCE_ID},not-a-uuid`)).rejects.toBeInstanceOf(BadRequestException);
      expect(instanceService.listUsage).not.toHaveBeenCalled();
    });

    it('names every malformed id in the 400 message', async () => {
      const { ctrl } = build();
      await expect(ctrl.listUsage(ORG_A, 'nope,also-nope')).rejects.toThrow(/nope, also-nope/);
    });

    it('an all-empty ids param passes an empty array through (means "no instances", not "all")', async () => {
      const { ctrl, instanceService } = build();
      await ctrl.listUsage(ORG_A, ',,');
      expect(instanceService.listUsage).toHaveBeenCalledWith(ORG_A, []);
    });
  });

  // ─── dependents ──────────────────────────────────────────────────────────
  describe('dependents', () => {
    it('GET /:id/dependents maps edges to DependentFlowDTO[]', async () => {
      const { ctrl, dependencyGraph } = build();
      const edges = [buildEdge('flow-1', { vertexId: 'v1', inputName: 'connectorInstanceId', componentName: 'Slack Send', componentVersion: 2 })];
      dependencyGraph.findInboundEdgesFresh.mockResolvedValue(edges);
      const out = await ctrl.dependents('org-1', 'ci-1');
      expect(dependencyGraph.findInboundEdgesFresh).toHaveBeenCalledWith({
        organizationId: 'org-1',
        targetType: NodeTypeENUM.CONNECTOR_INSTANCE,
        targetId: 'ci-1',
        refreshIfOlderThanMs: 5 * 60 * 1000,
      });
      expect(out).toEqual([{ flowId: 'flow-1', vertexId: 'v1', componentName: 'Slack Send', inputName: 'connectorInstanceId' }]);
    });

    it('returns empty array when no inbound edges exist', async () => {
      const { ctrl, dependencyGraph } = build();
      dependencyGraph.findInboundEdgesFresh.mockResolvedValue([]);
      const out = await ctrl.dependents(ORG_A, INSTANCE_ID);
      expect(out).toEqual([]);
    });
  });

  // ─── testInstance (bug #21: vault-merge test path) ────────────────────────
  describe('testInstance', () => {
    it('delegates to instanceService.testInstance with org, instanceId, and patch from body.fields', async () => {
      const { ctrl, instanceService } = build();

      const result = await ctrl.testInstance(ORG_A, 'stripe', INSTANCE_ID, {
        fields: { apiKey: 'sk_test_override' },
      });

      expect(instanceService.testInstance).toHaveBeenCalledWith(ORG_A, INSTANCE_ID, { apiKey: 'sk_test_override' });
      expect(result).toMatchObject({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 10 });
    });

    it('passes an empty patch when body.fields is absent (test exactly what is stored)', async () => {
      const { ctrl, instanceService } = build();

      await ctrl.testInstance(ORG_A, 'adp', INSTANCE_ID, {});

      expect(instanceService.testInstance).toHaveBeenCalledWith(ORG_A, INSTANCE_ID, {});
    });

    it('propagates NotFoundException from the service (cross-org or missing instance)', async () => {
      const { ctrl, instanceService } = build();
      instanceService.testInstance.mockRejectedValueOnce(new NotFoundException('ConnectorInstance not found'));

      await expect(ctrl.testInstance(ORG_A, 'adp', INSTANCE_ID, {})).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
