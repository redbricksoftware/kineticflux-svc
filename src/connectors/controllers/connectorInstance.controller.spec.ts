import { ConflictException, NotFoundException } from '@nestjs/common';
import { ConnectorInstance, ConnectorInstanceUsageDTO, CreateConnectorInstanceDTO, NodeTypeENUM, PermissionENUM, UpdateConnectorInstanceDTO } from '@kineticflux/shared-dto';
import { ConnectorAuthTypeENUM, ConnectorCategoryENUM, ConnectorStatusENUM, CredentialTestStatusENUM } from '@kineticflux/shared-dto';
import { ConnectorInstanceController } from './connectorInstance.controller.js';
import { ConnectorInstanceService } from '../services/connectorInstance.service.js';
import { DependencyGraphService } from '../../dependency-graph/services/dependencyGraph.service.js';

const ORG_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const INSTANCE_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const INSTANCE_ID_2 = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
const FLOW_ID = 'f1f1f1f1-f1f1-f1f1-f1f1-f1f1f1f1f1f1';
const USER_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

function buildInstance(): ConnectorInstance {
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: ORG_A,
    connectorId: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
    name: 'Production ADP',
    secretRefId: null,
    enabled: true,
    lastUsedAt: null,
    metadata: null,
    standardFields: {} as any,
    connector: {
      vendor: 'adp',
      displayName: 'ADP',
      icon: null,
      status: ConnectorStatusENUM.ACTIVE,
      allowedAuthTypes: [],
    } as any,
  } as ConnectorInstance;
}

function buildUsageDTO(connectorInstanceId = INSTANCE_ID, flows: ConnectorInstanceUsageDTO['flows'] = []): ConnectorInstanceUsageDTO {
  const dto = new ConnectorInstanceUsageDTO();
  dto.connectorInstanceId = connectorInstanceId;
  dto.flowCount = flows.length;
  dto.flows = flows;
  return dto;
}

function build() {
  const instanceService = {
    listForOrg: jest.fn().mockResolvedValue([buildInstance()]),
    findById: jest.fn().mockResolvedValue(buildInstance()),
    create: jest.fn().mockResolvedValue(buildInstance()),
    update: jest.fn().mockResolvedValue(buildInstance()),
    delete: jest.fn().mockResolvedValue(undefined),
    listUsage: jest.fn().mockResolvedValue([buildUsageDTO()]),
    previewTest: jest.fn().mockResolvedValue({ ok: true }),
    testInstance: jest.fn().mockResolvedValue({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 10 }),
  } as unknown as ConnectorInstanceService;

  const dependencyGraph = {
    findInboundEdgesFresh: jest.fn().mockResolvedValue([]),
  } as unknown as DependencyGraphService;

  const ctrl = new ConnectorInstanceController(instanceService, dependencyGraph);
  const mockUser = { sub: USER_ID, userPermissions: [{ organizationId: ORG_A, permissions: [PermissionENUM.CONNECTOR_MANAGE] }] } as any;
  return { ctrl, instanceService, dependencyGraph, mockUser };
}

describe('ConnectorInstanceController', () => {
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
      await ctrl.findOne(ORG_A, INSTANCE_ID);
      expect(instanceService.findById).toHaveBeenCalledWith(ORG_A, INSTANCE_ID);
    });

    it('propagates NotFoundException', async () => {
      const { ctrl, instanceService } = build();
      (instanceService.findById as jest.Mock).mockRejectedValue(new NotFoundException());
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
      (instanceService.previewTest as jest.Mock).mockResolvedValue({ ok: false, message: 'HeadBucket failed' });
      const result = await ctrl.previewTest(ORG_A, { connectorId: 'dddddddd-dddd-dddd-dddd-dddddddddddd' });
      expect(result).toEqual({ ok: false, message: 'HeadBucket failed' });
    });

    it('declares a 5/min/IP throttle so previewTest cannot be turned into a generic port-scanner via the SFTP/S3 host fields', () => {
      // @nestjs/throttler stores limit + ttl under per-named-throttler keys:
      // `THROTTLER:LIMIT${name}` and `THROTTLER:TTL${name}` (name === 'default'
      // for the global throttler we ship with).
      const proto = Object.getPrototypeOf(new ConnectorInstanceController({} as never));
      const limit = Reflect.getMetadata('THROTTLER:LIMITdefault', proto.previewTest);
      const ttl = Reflect.getMetadata('THROTTLER:TTLdefault', proto.previewTest);
      expect(limit).toBe(5);
      expect(ttl).toBe(60_000);
    });
  });

  describe('create', () => {
    it('delegates to instanceService.create with the org id and actor', async () => {
      const { ctrl, instanceService, mockUser } = build();
      const dto: CreateConnectorInstanceDTO = { connectorId: 'dddddddd-dddd-dddd-dddd-dddddddddddd', name: 'New ADP' };
      await ctrl.create(ORG_A, dto, mockUser);
      expect(instanceService.create).toHaveBeenCalledWith(ORG_A, dto, USER_ID);
    });
  });

  describe('update', () => {
    it('delegates to instanceService.update with correct args', async () => {
      const { ctrl, instanceService, mockUser } = build();
      const dto: UpdateConnectorInstanceDTO = { enabled: false };
      await ctrl.update(ORG_A, INSTANCE_ID, dto, mockUser);
      expect(instanceService.update).toHaveBeenCalledWith(ORG_A, INSTANCE_ID, dto, USER_ID);
    });
  });

  describe('delete', () => {
    it('delegates to instanceService.delete when no inbound edges', async () => {
      const { ctrl, instanceService, dependencyGraph, mockUser } = build();
      jest.spyOn(dependencyGraph, 'findInboundEdgesFresh').mockResolvedValue([]);
      await ctrl.delete(ORG_A, INSTANCE_ID, undefined, mockUser);
      expect(instanceService.delete).toHaveBeenCalledWith(ORG_A, INSTANCE_ID, USER_ID);
    });

    it('propagates ConflictException from instanceService.delete (task 1.4 usage safety)', async () => {
      const { ctrl, instanceService, dependencyGraph, mockUser } = build();
      jest.spyOn(dependencyGraph, 'findInboundEdgesFresh').mockResolvedValue([]);
      (instanceService.delete as jest.Mock).mockRejectedValue(new ConflictException({ code: 'CONNECTOR_INSTANCE_IN_USE', message: '1 flow(s)', flows: [] }));
      await expect(ctrl.delete(ORG_A, INSTANCE_ID, undefined, mockUser)).rejects.toBeInstanceOf(ConflictException);
    });

    it('throws ConflictException with DEPENDENT_FLOWS_EXIST when inbound edges exist and no force', async () => {
      const { ctrl, instanceService, dependencyGraph, mockUser } = build();
      jest.spyOn(dependencyGraph, 'findInboundEdgesFresh').mockResolvedValue([
        { sourceId: 'flow-1', sourceLocation: { vertexId: 'v1', inputName: 'connectorInstanceId', componentName: 'Slack', componentVersion: 1 } } as never,
      ]);
      await expect(ctrl.delete(ORG_A, INSTANCE_ID, undefined, mockUser)).rejects.toThrow(ConflictException);
      expect(instanceService.delete).not.toHaveBeenCalled();
    });

    it('bypasses the guard with ?force=true if user has ORG_DEPENDENCY_GRAPH_ADMIN', async () => {
      const { ctrl, instanceService, dependencyGraph } = build();
      jest.spyOn(dependencyGraph, 'findInboundEdgesFresh').mockResolvedValue([
        { sourceId: 'flow-1', sourceLocation: { vertexId: 'v1', inputName: 'connectorInstanceId', componentName: 'Slack', componentVersion: 1 } } as never,
      ]);
      const adminUser = {
        sub: USER_ID,
        userPermissions: [{ organizationId: null, permissions: [PermissionENUM.CONNECTOR_MANAGE, PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN] }],
      } as any;
      (instanceService.delete as jest.Mock) = jest.fn().mockResolvedValue(undefined);
      await ctrl.delete(ORG_A, INSTANCE_ID, 'true', adminUser);
      expect(instanceService.delete).toHaveBeenCalledWith(ORG_A, INSTANCE_ID, USER_ID, true);
    });

    it('does NOT bypass the guard with ?force=true if user lacks ORG_DEPENDENCY_GRAPH_ADMIN', async () => {
      const { ctrl, instanceService, dependencyGraph, mockUser } = build();
      jest.spyOn(dependencyGraph, 'findInboundEdgesFresh').mockResolvedValue([
        { sourceId: 'flow-1', sourceLocation: { vertexId: 'v1', inputName: 'connectorInstanceId', componentName: 'Slack', componentVersion: 1 } } as never,
      ]);
      await expect(ctrl.delete(ORG_A, INSTANCE_ID, 'true', mockUser)).rejects.toThrow(ConflictException);
      expect(instanceService.delete).not.toHaveBeenCalled();
    });

    it('rejects ?force=true when user has ORG_DEPENDENCY_GRAPH_ADMIN only for a DIFFERENT org', async () => {
      const { ctrl, instanceService, dependencyGraph } = build();
      jest.spyOn(dependencyGraph, 'findInboundEdgesFresh').mockResolvedValue([
        { sourceId: 'flow-1', sourceLocation: { vertexId: 'v1', inputName: 'connectorInstanceId', componentName: 'Slack', componentVersion: 1 } } as never,
      ]);
      const user = {
        sub: 'u1',
        userPermissions: [
          { organizationId: ORG_A, permissions: [PermissionENUM.CONNECTOR_MANAGE] },
          // Admin permission is for a DIFFERENT org — must NOT satisfy the org-scoped check
          { organizationId: 'org-other', permissions: [PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN] },
        ],
      } as never;
      await expect(ctrl.delete(ORG_A, INSTANCE_ID, 'true', user)).rejects.toThrow(ConflictException);
      expect(instanceService.delete).not.toHaveBeenCalled();
    });
  });

  describe('PATCH :vendor/instances/:instanceId', () => {
    it('delegates to instanceService.update with (orgId, instanceId, body, userId)', async () => {
      const { ctrl, instanceService, mockUser } = build();
      const updated = { ...buildInstance(), name: 'New' };
      (instanceService.update as jest.Mock).mockResolvedValue(updated);
      (instanceService.findById as jest.Mock).mockResolvedValue(updated);
      const result = await ctrl.patchByVendor(ORG_A, 'adp', INSTANCE_ID, { name: 'New' }, mockUser);
      expect(instanceService.update).toHaveBeenCalledWith(ORG_A, INSTANCE_ID, { name: 'New' }, USER_ID);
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
      (instanceService.listUsage as jest.Mock).mockResolvedValue([usageWithFlow]);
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
  });

  // ─── dependents ──────────────────────────────────────────────────────────
  describe('dependents', () => {
    it('GET /:id/dependents maps edges to DependentFlowDTO[]', async () => {
      const { ctrl, dependencyGraph } = build();
      const edges = [
        {
          sourceId: 'flow-1',
          sourceLocation: { vertexId: 'v1', inputName: 'connectorInstanceId', componentName: 'Slack Send', componentVersion: 2 },
        },
      ];
      jest.spyOn(dependencyGraph, 'findInboundEdgesFresh').mockResolvedValue(edges as never);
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
      jest.spyOn(dependencyGraph, 'findInboundEdgesFresh').mockResolvedValue([]);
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
      (instanceService.testInstance as jest.Mock).mockRejectedValueOnce(new NotFoundException('ConnectorInstance not found'));

      await expect(ctrl.testInstance(ORG_A, 'adp', INSTANCE_ID, {})).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
