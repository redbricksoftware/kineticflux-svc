import { Test, TestingModule } from '@nestjs/testing';
import { LastRunVertexOutputDTO } from '@kineticflux/shared-dto';
import { LastRunOutputController } from './last-run-output.controller.js';
import { LastRunOutputService } from '../services/last-run-output.service.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { type RequestUser } from '../../auth/decorators/user.decorator.js';

const ORG = '11111111-1111-1111-1111-111111111111';
const FLOW_ID = 'flow-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const VERTEX_ID = 'vertex-1';
const MOCK_USER = { sub: 'user-1', organizationId: ORG } as unknown as RequestUser;

describe('LastRunOutputController', () => {
  let controller: LastRunOutputController;
  let serviceMock: { getLastRunOutput: jest.Mock };

  beforeEach(async () => {
    serviceMock = { getLastRunOutput: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [LastRunOutputController],
      providers: [{ provide: LastRunOutputService, useValue: serviceMock }],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get<LastRunOutputController>(LastRunOutputController);
  });

  it('returns the DTO from the service', async () => {
    const expected: LastRunVertexOutputDTO = {
      outputJson: { key: 'value' },
      runId: 'run-1',
      runEndedAt: '2026-05-24T12:00:00.000Z',
    };
    serviceMock.getLastRunOutput.mockResolvedValue(expected);

    const result = await controller.getLastRunOutput(ORG, FLOW_ID, VERTEX_ID, MOCK_USER);

    expect(result).toEqual(expected);
    expect(serviceMock.getLastRunOutput).toHaveBeenCalledWith(ORG, FLOW_ID, VERTEX_ID);
  });

  it('returns all-null DTO when service returns no run', async () => {
    const expected: LastRunVertexOutputDTO = { outputJson: null, runId: null, runEndedAt: null };
    serviceMock.getLastRunOutput.mockResolvedValue(expected);

    const result = await controller.getLastRunOutput(ORG, FLOW_ID, VERTEX_ID, MOCK_USER);

    expect(result).toEqual({ outputJson: null, runId: null, runEndedAt: null });
  });

  it('has FLOW_EDIT permission requirement declared on the handler', () => {
    // Verify via Reflect metadata that RequirePermissions(FLOW_EDIT) is applied
    const proto = LastRunOutputController.prototype as unknown as Record<string, object>;
    const metadata: unknown = Reflect.getMetadata('permissions', proto.getLastRunOutput);
    expect(metadata).toBeDefined();
    expect(metadata).toContain('FLOW_EDIT');
  });
});
