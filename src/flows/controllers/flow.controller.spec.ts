import { BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { CreateFlowDTO, Flow } from '@integrationbuilder/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { FlowService } from '../services/flow.service';
import { FlowController } from './flow.controller';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ACTOR = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const FLOW_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const TEMPLATE_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const OTHER_ORG = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';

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
    findOne: jest.fn(),
    update: jest.fn(),
  };

  beforeEach(async () => {
    service.create.mockReset();
    service.findOne.mockReset();
    service.update.mockReset();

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

  describe('POST / (create)', () => {
    it('returns the new flow and delegates to FlowService.create', async () => {
      const flow = buildFlow({ basedOnTemplateId: TEMPLATE_ID });
      service.create.mockResolvedValueOnce(flow);

      const dto: CreateFlowDTO = {
        organizationId: ORG,
        name: 'Test Flow',
        basedOnTemplateId: TEMPLATE_ID,
      };
      const req = { user: { sub: ACTOR } };

      const result = await controller.create(ORG, dto, req as never);

      expect(service.create).toHaveBeenCalledWith(ORG, dto, ACTOR);
      expect(result).toBe(flow);
    });

    it('returns 201 with the created flow when basedOnTemplateId is omitted', async () => {
      const flow = buildFlow();
      service.create.mockResolvedValueOnce(flow);

      const dto: CreateFlowDTO = { organizationId: ORG, name: 'Test Flow' };
      const req = { user: { sub: ACTOR } };

      const result = await controller.create(ORG, dto, req as never);

      expect(service.create).toHaveBeenCalledWith(ORG, dto, ACTOR);
      expect(result.basedOnTemplateId).toBeNull();
    });

    it('throws BadRequestException when body.organizationId does not match path :orgId', async () => {
      const dto: CreateFlowDTO = {
        organizationId: OTHER_ORG, // mismatch
        name: 'Test Flow',
      };
      const req = { user: { sub: ACTOR } };

      await expect(
        controller.create(ORG, dto, req as never),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(service.create).not.toHaveBeenCalled();
    });

    it('does NOT throw when body.organizationId matches path :orgId', async () => {
      const flow = buildFlow();
      service.create.mockResolvedValueOnce(flow);

      const dto: CreateFlowDTO = { organizationId: ORG, name: 'Test Flow' };
      const req = { user: { sub: ACTOR } };

      await expect(
        controller.create(ORG, dto, req as never),
      ).resolves.toBe(flow);
    });
  });

  describe('GET /:flowId (getOne)', () => {
    it('delegates to FlowService.findOne', async () => {
      const flow = buildFlow();
      service.findOne.mockResolvedValueOnce(flow);

      const result = await controller.getOne(ORG, FLOW_ID);

      expect(service.findOne).toHaveBeenCalledWith(ORG, FLOW_ID);
      expect(result).toBe(flow);
    });
  });

  describe('PATCH /:flowId (patch)', () => {
    it('delegates to FlowService.update', async () => {
      const flow = buildFlow({ name: 'Updated' });
      service.update.mockResolvedValueOnce(flow);

      const result = await controller.patch(ORG, FLOW_ID, { name: 'Updated' });

      expect(service.update).toHaveBeenCalledWith(ORG, FLOW_ID, { name: 'Updated' });
      expect(result).toBe(flow);
    });
  });
});
