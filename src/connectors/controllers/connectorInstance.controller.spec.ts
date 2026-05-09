import { NotFoundException } from '@nestjs/common';
import { ConnectorInstance, CreateConnectorInstanceDTO, UpdateConnectorInstanceDTO } from '@kineticflux/shared-dto';
import { ConnectorAuthTypeENUM, ConnectorCategoryENUM, ConnectorStatusENUM } from '@kineticflux/shared-dto';
import { ConnectorInstanceController } from './connectorInstance.controller';
import { ConnectorInstanceService } from '../services/connectorInstance.service';

const ORG_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const INSTANCE_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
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
  } as ConnectorInstance;
}

function build() {
  const instanceService = {
    listForOrg: jest.fn().mockResolvedValue([buildInstance()]),
    findById: jest.fn().mockResolvedValue(buildInstance()),
    create: jest.fn().mockResolvedValue(buildInstance()),
    update: jest.fn().mockResolvedValue(buildInstance()),
    delete: jest.fn().mockResolvedValue(undefined),
  } as unknown as ConnectorInstanceService;

  const ctrl = new ConnectorInstanceController(instanceService);
  const mockUser = { sub: USER_ID } as any;
  return { ctrl, instanceService, mockUser };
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
    it('delegates to instanceService.delete', async () => {
      const { ctrl, instanceService, mockUser } = build();
      await ctrl.delete(ORG_A, INSTANCE_ID, mockUser);
      expect(instanceService.delete).toHaveBeenCalledWith(ORG_A, INSTANCE_ID, USER_ID);
    });
  });
});
