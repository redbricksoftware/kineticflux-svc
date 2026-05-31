import { Test, TestingModule } from '@nestjs/testing';
import { RunInspectorController } from './runInspector.controller.js';
import { RunInspectorService } from '../services/runInspector.service.js';
import { Reflector } from '@nestjs/core';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import { PermissionENUM } from '@kineticflux/shared-dto';

describe('RunInspectorController', () => {
  let controller: RunInspectorController;
  let service: { getVertexOutput: jest.Mock; getVertexInput: jest.Mock; getError: jest.Mock };

  beforeEach(async () => {
    service = {
      getVertexOutput: jest.fn(),
      getVertexInput: jest.fn(),
      getError: jest.fn(),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [RunInspectorController],
      providers: [{ provide: RunInspectorService, useValue: service }],
    }).compile();

    controller = moduleRef.get(RunInspectorController);
  });

  it('getVertexOutput delegates to the service', async () => {
    service.getVertexOutput.mockResolvedValueOnce({ output: { ok: true } });
    const out = await controller.getVertexOutput('org-1', 'fr-1', 'v-1');
    expect(service.getVertexOutput).toHaveBeenCalledWith('org-1', 'fr-1', 'v-1');
    expect(out).toEqual({ output: { ok: true } });
  });

  it('getVertexInput delegates to the service (bug #6)', async () => {
    service.getVertexInput.mockResolvedValueOnce({ input: { url: 'https://wired' } });
    const out = await controller.getVertexInput('org-1', 'fr-1', 'v-1');
    expect(service.getVertexInput).toHaveBeenCalledWith('org-1', 'fr-1', 'v-1');
    expect(out).toEqual({ input: { url: 'https://wired' } });
  });

  it('getError delegates to the service', async () => {
    service.getError.mockResolvedValueOnce({ error: { type: 'X', message: 'y' } });
    const out = await controller.getError('org-1', 'fr-1');
    expect(service.getError).toHaveBeenCalledWith('org-1', 'fr-1');
    expect(out).toEqual({ error: { type: 'X', message: 'y' } });
  });

  it('routes carry FLOW_READ permission decorator', () => {
    const reflector = new Reflector();
    const proto = RunInspectorController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    const outputPerms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.getVertexOutput);
    const inputPerms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.getVertexInput);
    const errorPerms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.getError);
    expect(outputPerms).toContain(PermissionENUM.FLOW_READ);
    expect(inputPerms).toContain(PermissionENUM.FLOW_READ);
    expect(errorPerms).toContain(PermissionENUM.FLOW_READ);
  });
});
