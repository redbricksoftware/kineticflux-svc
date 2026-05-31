import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import { RunArtifactsController } from './run-artifacts.controller.js';
import { RunArtifactService } from '../services/run-artifact.service.js';

describe('RunArtifactsController — permission metadata', () => {
  let controller: RunArtifactsController;
  let reflector: Reflector;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      controllers: [RunArtifactsController],
      providers: [
        Reflector,
        {
          provide: RunArtifactService,
          useValue: {
            listForRun: jest.fn().mockResolvedValue([]),
            getOne: jest.fn().mockResolvedValue({}),
            deleteOne: jest.fn().mockResolvedValue(undefined),
          },
        },
      ],
    }).compile();

    controller = module.get(RunArtifactsController);
    reflector = new Reflector();
  });

  it('listForRun requires FLOW_READ', () => {
    const proto = RunArtifactsController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    const meta = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.listForRun);
    expect(meta).toContain(PermissionENUM.FLOW_READ);
  });

  it('getOne requires FLOW_READ', () => {
    const proto = RunArtifactsController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    const meta = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.getOne);
    expect(meta).toContain(PermissionENUM.FLOW_READ);
  });

  it('deleteOne requires FLOW_EDIT', () => {
    const proto = RunArtifactsController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    const meta = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.deleteOne);
    expect(meta).toContain(PermissionENUM.FLOW_EDIT);
  });

  it('listForRun delegates to service', async () => {
    const service = { listForRun: jest.fn().mockResolvedValue([{ runArtifactId: 'a' }]) };
    (controller as unknown as { artifactService: typeof service }).artifactService = service;
    const result = await controller.listForRun('org-1', 'run-1');
    expect(service.listForRun).toHaveBeenCalledWith('org-1', 'run-1');
    expect(result).toHaveLength(1);
  });

  it('getOne delegates to service', async () => {
    const service = { getOne: jest.fn().mockResolvedValue({ runArtifactId: 'a' }) };
    (controller as unknown as { artifactService: typeof service }).artifactService = service;
    const result = await controller.getOne('org-1', 'artifact-1');
    expect(service.getOne).toHaveBeenCalledWith('org-1', 'artifact-1');
    expect(result).toMatchObject({ runArtifactId: 'a' });
  });
});
