import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { RunInspectorService } from './runInspector.service';

describe('RunInspectorService', () => {
  let service: RunInspectorService;
  let runsReadRepo: jest.Mocked<Pick<Repository<FlowRun>, 'findOne'>>;

  beforeEach(async () => {
    runsReadRepo = { findOne: jest.fn() };
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        RunInspectorService,
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: runsReadRepo },
      ],
    }).compile();
    service = moduleRef.get(RunInspectorService);
  });

  describe('getVertexOutput', () => {
    it('returns the vertex output when present', async () => {
      runsReadRepo.findOne.mockResolvedValueOnce({
        flowRunId: 'fr-1',
        organizationId: 'org-1',
        result: { outputs: { 'v-1': { hello: 'world' } } },
      } as unknown as FlowRun);
      const out = await service.getVertexOutput('org-1', 'fr-1', 'v-1');
      expect(runsReadRepo.findOne).toHaveBeenCalledWith({
        where: { flowRunId: 'fr-1', organizationId: 'org-1' },
      });
      expect(out).toEqual({ output: { hello: 'world' } });
    });

    it('returns { output: null } when result is null (in-flight)', async () => {
      runsReadRepo.findOne.mockResolvedValueOnce({
        flowRunId: 'fr-1',
        organizationId: 'org-1',
        result: null,
      } as unknown as FlowRun);
      const out = await service.getVertexOutput('org-1', 'fr-1', 'v-1');
      expect(out).toEqual({ output: null });
    });

    it('returns { output: null } when the vertexId is missing from outputs', async () => {
      runsReadRepo.findOne.mockResolvedValueOnce({
        flowRunId: 'fr-1',
        organizationId: 'org-1',
        result: { outputs: { 'other-vertex': {} } },
      } as unknown as FlowRun);
      const out = await service.getVertexOutput('org-1', 'fr-1', 'v-1');
      expect(out).toEqual({ output: null });
    });

    it('throws NotFoundException for org-mismatch / missing row', async () => {
      runsReadRepo.findOne.mockResolvedValueOnce(null);
      await expect(service.getVertexOutput('org-x', 'fr-1', 'v-1')).rejects.toThrow(NotFoundException);
    });
  });

  describe('getError', () => {
    it('returns the terminal error JSON when present', async () => {
      const err = { type: 'ComponentExecutionError', message: 'boom', stack: '...', details: { vertexId: 'v-2', componentType: 'http_request' } };
      runsReadRepo.findOne.mockResolvedValueOnce({
        flowRunId: 'fr-1',
        organizationId: 'org-1',
        error: err,
      } as unknown as FlowRun);
      const out = await service.getError('org-1', 'fr-1');
      expect(out).toEqual({ error: err });
    });

    it('returns { error: null } when the column is null', async () => {
      runsReadRepo.findOne.mockResolvedValueOnce({
        flowRunId: 'fr-1',
        organizationId: 'org-1',
        error: null,
      } as unknown as FlowRun);
      const out = await service.getError('org-1', 'fr-1');
      expect(out).toEqual({ error: null });
    });

    it('throws NotFoundException for org-mismatch / missing row', async () => {
      runsReadRepo.findOne.mockResolvedValueOnce(null);
      await expect(service.getError('org-x', 'fr-1')).rejects.toThrow(NotFoundException);
    });
  });
});
