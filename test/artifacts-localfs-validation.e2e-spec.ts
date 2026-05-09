/**
 * Artifact Storage — LocalFS destination validation smoke tests.
 *
 * Phase 1: The IsDestination validator in shared-dto rejects LOCAL_FS at the
 * DTO layer, so no LOCAL_FS rows will exist in practice. This file tests the
 * validation skeleton and will be expanded when Phase 3 ships.
 *
 * In Phase 1 the tests here are effectively stubs: they document the intended
 * behavior once Phase 3 (LocalFS + on-prem agent) ships. The ArtifactValidation
 * Service's validateForSave is tested at the unit level.
 *
 * See: meta/docs/superpowers/specs/2026-05-08-artifact-storage-design.md §13.1, §14 Phase 3
 */
import { ArtifactValidationService } from '../src/artifacts/services/artifact-validation.service';
import { DestinationKindENUM } from '@kineticflux/shared-dto/dist/shared/enums';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Runner } from '@kineticflux/shared-dto/dist/runners/runner.entity';

describe('ArtifactValidationService — LocalFS flow-save validation', () => {
  let service: ArtifactValidationService;

  beforeEach(async () => {
    const runnerReadRepo = { findOne: jest.fn() };

    const module = await Test.createTestingModule({
      providers: [
        ArtifactValidationService,
        { provide: getRepositoryToken(Runner, 'read'), useValue: runnerReadRepo },
      ],
    }).compile();

    service = module.get(ArtifactValidationService);
  });

  it('Phase 1 smoke: empty graph returns no errors or warnings', async () => {
    const result = await service.validateForSave({ nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } });
    expect(result.errors).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
  });

  it('Phase 1 smoke: graph with S3 destination returns no errors', async () => {
    const graph = {
      nodes: [
        {
          id: 'v1',
          type: 'component',
          data: {
            destinationInputs: ['destination'],
            inputs: {
              destination: { kind: DestinationKindENUM.S3, connectorInstanceId: 'ci', bucketKey: 'k' },
            },
          },
          position: { x: 0, y: 0 },
        },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    const result = await service.validateForSave(graph as never);
    expect(result.errors).toHaveLength(0);
  });

  it.todo('Phase 3: graph with LOCAL_FS destination + cloud runner target → 422 error');
  it.todo('Phase 3: graph with LOCAL_FS destination + no target → warning (unrunnable)');
  it.todo('Phase 3: graph with LOCAL_FS destination + self-hosted runner → no error');
  it.todo('Phase 3: validateForEnqueue re-validates LOCAL_FS against live runner capabilities');
});
