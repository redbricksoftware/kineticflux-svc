import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { RunInspectorService } from './runInspector.service';

describe('RunInspectorService', () => {
  let service: RunInspectorService;
  let runsReadRepo: jest.Mocked<Pick<Repository<FlowRun>, 'findOne' | 'createQueryBuilder'>>;
  let qb: {
    where: jest.Mock;
    andWhere: jest.Mock;
    orderBy: jest.Mock;
    limit: jest.Mock;
    getOne: jest.Mock;
  };

  beforeEach(async () => {
    qb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      getOne: jest.fn(),
    };
    runsReadRepo = {
      findOne: jest.fn(),
      createQueryBuilder: jest.fn().mockReturnValue(qb) as unknown as jest.Mock,
    };
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [RunInspectorService, { provide: getRepositoryToken(FlowRun, 'read'), useValue: runsReadRepo }],
    }).compile();
    service = moduleRef.get(RunInspectorService);
  });

  describe('getVertexOutput', () => {
    it('returns the vertex output when present', async () => {
      runsReadRepo.findOne.mockResolvedValueOnce({
        flowRunId: 'fr-1',
        organizationId: 'org-1',
        result: { outputs: { 'v-1': { hello: 'world' } } },
      });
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
      });
      const out = await service.getVertexOutput('org-1', 'fr-1', 'v-1');
      expect(out).toEqual({ output: null });
    });

    it('returns { output: null } when the vertexId is missing from outputs', async () => {
      runsReadRepo.findOne.mockResolvedValueOnce({
        flowRunId: 'fr-1',
        organizationId: 'org-1',
        result: { outputs: { 'other-vertex': {} } },
      });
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
      });
      const out = await service.getError('org-1', 'fr-1');
      expect(out).toEqual({ error: err });
    });

    it('returns { error: null } when the column is null', async () => {
      runsReadRepo.findOne.mockResolvedValueOnce({
        flowRunId: 'fr-1',
        organizationId: 'org-1',
        error: null,
      });
      const out = await service.getError('org-1', 'fr-1');
      expect(out).toEqual({ error: null });
    });

    it('throws NotFoundException for org-mismatch / missing row', async () => {
      runsReadRepo.findOne.mockResolvedValueOnce(null);
      await expect(service.getError('org-x', 'fr-1')).rejects.toThrow(NotFoundException);
    });
  });

  describe('getLatestVertexOutput', () => {
    it('returns the latest run output keyed by vertexId', async () => {
      const finishedAt = new Date('2026-05-15T12:00:00Z');
      qb.getOne.mockResolvedValueOnce({
        flowRunId: 'fr-2',
        organizationId: 'org-1',
        flowId: 'flow-1',
        finishedAt,
        enqueuedAt: new Date('2026-05-15T11:50:00Z'),
        result: { outputs: { 'v-1': { response: 'hello' } } },
      });
      const out = await service.getLatestVertexOutput('org-1', 'flow-1', 'v-1');
      expect(runsReadRepo.createQueryBuilder).toHaveBeenCalledWith('run');
      expect(qb.where).toHaveBeenCalledWith('run.organizationId = :organizationId', { organizationId: 'org-1' });
      expect(qb.andWhere).toHaveBeenCalledWith('run.flowId = :flowId', { flowId: 'flow-1' });
      expect(qb.andWhere).toHaveBeenCalledWith("run.result -> 'outputs' -> :vertexId IS NOT NULL", { vertexId: 'v-1' });
      expect(qb.orderBy).toHaveBeenCalledWith('run.enqueuedAt', 'DESC');
      expect(qb.limit).toHaveBeenCalledWith(1);
      expect(out).toEqual({
        flowRunId: 'fr-2',
        output: { response: 'hello' },
        capturedAt: '2026-05-15T12:00:00.000Z',
      });
    });

    it('falls back to enqueuedAt when finishedAt is null', async () => {
      qb.getOne.mockResolvedValueOnce({
        flowRunId: 'fr-3',
        flowId: 'flow-1',
        finishedAt: null,
        enqueuedAt: new Date('2026-05-15T11:50:00Z'),
        result: { outputs: { 'v-1': { response: 'partial' } } },
      });
      const out = await service.getLatestVertexOutput('org-1', 'flow-1', 'v-1');
      expect(out.capturedAt).toBe('2026-05-15T11:50:00.000Z');
    });

    it('returns null envelope when no run has produced output for the vertex', async () => {
      qb.getOne.mockResolvedValueOnce(null);
      const out = await service.getLatestVertexOutput('org-1', 'flow-1', 'v-1');
      expect(out).toEqual({ flowRunId: null, output: null, capturedAt: null });
    });
  });
});
