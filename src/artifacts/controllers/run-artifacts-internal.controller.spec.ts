import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { RunArtifactsInternalController } from './run-artifacts-internal.controller.js';
import { RunArtifactService } from '../services/run-artifact.service.js';
import { InternalRunnerGuard } from '../guards/internal-runner.guard.js';
import { Reflector } from '@nestjs/core';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreateRunArtifactDTO } from '@kineticflux/shared-dto/run-artifact/dto/create-run-artifact.dto';

const CONNECTOR = '11111111-1111-4111-8111-111111111111';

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
        // InternalRunnerGuard requires Redis for nonce replay protection.
        // Unit tests stub it out — replay protection is tested in the guard's own spec.
        { provide: SHARED_REDIS_CLIENT, useValue: { set: jest.fn().mockResolvedValue('OK') } },
        {
          // Read replica injected for org-id resolution (audit svc-H2).
          provide: getRepositoryToken(FlowRun, 'read'),
          useValue: {
            createQueryBuilder: jest.fn().mockReturnValue({
              comment: jest.fn().mockReturnThis(),
              select: jest.fn().mockReturnThis(),
              where: jest.fn().mockReturnThis(),
              getOne: jest.fn().mockResolvedValue({ flowRunId: 'run-001', organizationId: 'org-001', flowSnapshot: { nodes: [{ data: { storage: CONNECTOR } }] } }),
            }),
            // findWithReplicaFallback skips the fallback when both repos share a
            // connection; distinct sentinels keep the fallback reachable here.
            manager: { connection: { name: 'read' } },
          },
        },
        {
          // RES-SVC-12r: primary fallback, consulted only on a replica miss.
          provide: getRepositoryToken(FlowRun),
          useValue: {
            createQueryBuilder: jest.fn().mockReturnValue({
              comment: jest.fn().mockReturnThis(),
              select: jest.fn().mockReturnThis(),
              where: jest.fn().mockReturnThis(),
              getOne: jest.fn().mockResolvedValue({ flowRunId: 'run-001', organizationId: 'org-001', flowSnapshot: { nodes: [{ data: { storage: CONNECTOR } }] } }),
            }),
            // findWithReplicaFallback skips the fallback when both repos share a
            // connection; distinct sentinels keep the fallback reachable here.
            manager: { connection: { name: 'default' } },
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
    const guards: unknown = Reflect.getMetadata('__guards__', RunArtifactsInternalController);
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
          destination: { kind: 'S3', connectorInstanceId: CONNECTOR, bucketKey: 'k' },
          filename: 'out.csv',
          mimeType: 'text/csv',
          sizeBytes: 100,
          checksum: 'abc',
        },
      ],
    };

    const result = await controller.batchCreate('run-001', body as unknown as { records: CreateRunArtifactDTO[] });
    expect(service.createBatch).toHaveBeenCalled();
    expect(result).toHaveProperty('artifacts');
  });

  it.each(['destination', 'destinationRef'])('takes only a connection that the run uses (%s)', async (field) => {
    const records = [{ [field]: { connectorInstanceId: '22222222-2222-4222-8222-222222222222' } }] as unknown as CreateRunArtifactDTO[];
    await expect(controller.batchCreate('run-001', { records })).rejects.toMatchObject({ status: 403 });
  });

  // -------------------------------------------------------------------------
  // M20 — wire body must validate against CreateRunArtifactDTO under the same
  // {whitelist, forbidNonWhitelisted, transform} options the global pipe uses.
  // createBatch reads dto fields via unchecked casts; the controller boundary
  // is the only thing keeping those casts safe, so pin the contract here.
  // -------------------------------------------------------------------------
  describe('CreateRunArtifactDTO wire contract (M20)', () => {
    const VALIDATION_OPTS = { whitelist: true, forbidNonWhitelisted: true };

    const validRecord = {
      flowRunId: '6f2c7e1a-7b1d-4e1d-9f2e-2a8b1c4d6e10',
      vertexId: 'v1',
      destinationKind: 'S3',
      destinationRef: { bucketKey: 'k', bucket: 'b', region: 'us-east-1' },
      destination: { kind: 'S3', connectorInstanceId: '6f1e2d3c-4b5a-4c6d-8e7f-0a1b2c3d4e5f', bucketKey: 'k' },
      filename: 'out.csv',
      mimeType: 'text/csv',
      sizeBytes: 100,
      checksum: 'a'.repeat(64),
    };

    it('accepts a well-formed record', () => {
      const dto = plainToInstance(CreateRunArtifactDTO, validRecord);
      expect(validateSync(dto, VALIDATION_OPTS)).toHaveLength(0);
    });

    it('rejects an unknown top-level property (forbidNonWhitelisted)', () => {
      const dto = plainToInstance(CreateRunArtifactDTO, { ...validRecord, injected: 'evil' });
      const errors = validateSync(dto, VALIDATION_OPTS);
      expect(errors.some((e) => e.property === 'injected')).toBe(true);
    });

    it('rejects a record missing a required scalar', () => {
      const { filename: _omit, ...missing } = validRecord;
      const dto = plainToInstance(CreateRunArtifactDTO, missing);
      const errors = validateSync(dto, VALIDATION_OPTS);
      expect(errors.some((e) => e.property === 'filename')).toBe(true);
    });

    it('rejects a non-UUID flowRunId', () => {
      const dto = plainToInstance(CreateRunArtifactDTO, { ...validRecord, flowRunId: 'not-a-uuid' });
      const errors = validateSync(dto, VALIDATION_OPTS);
      expect(errors.some((e) => e.property === 'flowRunId')).toBe(true);
    });

    it('rejects a negative sizeBytes', () => {
      const dto = plainToInstance(CreateRunArtifactDTO, { ...validRecord, sizeBytes: -1 });
      const errors = validateSync(dto, VALIDATION_OPTS);
      expect(errors.some((e) => e.property === 'sizeBytes')).toBe(true);
    });
  });
});
