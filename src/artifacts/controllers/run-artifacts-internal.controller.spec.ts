import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { RunArtifactsInternalController } from './run-artifacts-internal.controller';
import { RunArtifactService } from '../services/run-artifact.service';
import { InternalRunnerGuard } from '../guards/internal-runner.guard';
import { Reflector } from '@nestjs/core';
import { APP_GUARD } from '@nestjs/core';

describe('RunArtifactsInternalController — guard wiring', () => {
  let controller: RunArtifactsInternalController;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      controllers: [RunArtifactsInternalController],
      providers: [
        Reflector,
        {
          provide: RunArtifactService,
          useValue: {
            createBatch: jest.fn().mockResolvedValue([]),
          },
        },
        {
          // Read replica injected for org-id resolution (audit svc-H2).
          provide: getRepositoryToken(FlowRun, 'read'),
          useValue: {
            createQueryBuilder: jest.fn().mockReturnValue({
              comment: jest.fn().mockReturnThis(),
              select: jest.fn().mockReturnThis(),
              where: jest.fn().mockReturnThis(),
              getOne: jest.fn().mockResolvedValue({ flowRunId: 'run-001', organizationId: 'org-001' }),
            }),
          },
        },
      ],
    }).compile();

    controller = module.get(RunArtifactsInternalController);
  });

  it('controller is defined', () => {
    expect(controller).toBeDefined();
  });

  it('InternalRunnerGuard is applied via @UseGuards', () => {
    // Get the guards metadata from the controller class
    const guards = Reflect.getMetadata('__guards__', RunArtifactsInternalController);
    expect(guards).toBeDefined();
    expect(guards).toContain(InternalRunnerGuard);
  });

  it('batchCreate delegates to service', async () => {
    const service = { createBatch: jest.fn().mockResolvedValue([{ runArtifactId: 'a' }]) };
    (controller as unknown as { artifactService: typeof service }).artifactService = service;

    const body = {
      records: [
        {
          flowRunId: 'run-001',
          vertexId: 'v1',
          destinationKind: 'S3',
          destinationRef: { bucketKey: 'k', bucket: 'b', region: 'us-east-1' },
          destination: { kind: 'S3', connectorInstanceId: 'ci', bucketKey: 'k' },
          filename: 'out.csv',
          mimeType: 'text/csv',
          sizeBytes: 100,
          checksum: 'abc',
        },
      ],
    };

    const result = await controller.batchCreate('run-001', body as never);
    expect(service.createBatch).toHaveBeenCalled();
    expect(result).toHaveProperty('artifacts');
  });
});
