import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FlowDiagnosis, FlowDiagnosisStatusENUM, FlowRun, RunStatusENUM, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import { signatureOfRun } from './runErrorSignature.js';
import { DiagnosisQueryService } from './diagnosisQuery.service.js';

describe('DiagnosisQueryService', () => {
  let service: DiagnosisQueryService;
  let diagRead: jest.Mocked<Pick<Repository<FlowDiagnosis>, 'findOne' | 'find'>>;
  let runRead: jest.Mocked<Pick<Repository<FlowRun>, 'findOne'>>;
  let vertexResults: { findByRunId: jest.Mock };

  beforeEach(async () => {
    diagRead = { findOne: jest.fn(), find: jest.fn() };
    runRead = { findOne: jest.fn() };
    vertexResults = { findByRunId: jest.fn().mockResolvedValue([]) };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [DiagnosisQueryService, { provide: getRepositoryToken(FlowDiagnosis, 'read'), useValue: diagRead }, { provide: getRepositoryToken(FlowRun, 'read'), useValue: runRead }, { provide: FlowRunVertexResultService, useValue: vertexResults }],
    }).compile();

    service = moduleRef.get(DiagnosisQueryService);
  });

  function makeDiagnosis(overrides: Partial<FlowDiagnosis> = {}): FlowDiagnosis {
    return {
      diagnosisId: 'diag-1',
      organizationId: 'org-1',
      flowId: 'flow-1',
      flowRunId: 'run-1',
      status: FlowDiagnosisStatusENUM.PENDING,
      ...overrides,
    } as FlowDiagnosis;
  }

  describe('getForRun', () => {
    it('own row of ANY status wins over the flow-latest COMPLETED row — never even looks up the flow-latest fallback', async () => {
      const own = makeDiagnosis({ diagnosisId: 'diag-own', status: FlowDiagnosisStatusENUM.PENDING });
      diagRead.findOne.mockResolvedValueOnce(own);

      const out = await service.getForRun('org-1', 'run-1');

      expect(out).toEqual({ relation: 'OWN', diagnosis: own, isSameError: true });
      expect(diagRead.findOne).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', flowRunId: 'run-1' },
        order: { standardFields: { createdDate: 'DESC' } },
      });
      // Own-row hit short-circuits: no run/flow resolution needed for a fallback.
      expect(runRead.findOne).not.toHaveBeenCalled();
      expect(diagRead.findOne).toHaveBeenCalledTimes(1);
    });

    it("falls back to the flow's latest COMPLETED diagnosis when the run has none of its own", async () => {
      diagRead.findOne.mockResolvedValueOnce(null); // own miss
      runRead.findOne.mockResolvedValueOnce({ flowId: 'flow-1' } as FlowRun);
      const latest = makeDiagnosis({ diagnosisId: 'diag-latest', flowRunId: 'other-run', status: FlowDiagnosisStatusENUM.COMPLETED });
      diagRead.findOne.mockResolvedValueOnce(latest);

      const out = await service.getForRun('org-1', 'run-1');

      expect(out).toEqual({ relation: 'LATEST_FOR_FLOW', diagnosis: latest, isSameError: false });
      expect(runRead.findOne).toHaveBeenCalledWith({ where: { flowRunId: 'run-1', organizationId: 'org-1' }, select: { flowId: true, status: true, error: true } });
      expect(diagRead.findOne).toHaveBeenNthCalledWith(2, {
        where: { organizationId: 'org-1', flowId: 'flow-1', status: FlowDiagnosisStatusENUM.COMPLETED },
        order: { standardFields: { createdDate: 'DESC' } },
      });
    });

    it('the flow-latest fallback requires COMPLETED — 404s when the flow has no completed diagnosis (even if it has other-status rows)', async () => {
      diagRead.findOne.mockResolvedValueOnce(null); // own miss
      runRead.findOne.mockResolvedValueOnce({ flowId: 'flow-1' } as FlowRun);
      diagRead.findOne.mockResolvedValueOnce(null); // status=COMPLETED query finds nothing

      await expect(service.getForRun('org-1', 'run-1')).rejects.toThrow(NotFoundException);
      expect(diagRead.findOne).toHaveBeenNthCalledWith(2, {
        where: { organizationId: 'org-1', flowId: 'flow-1', status: FlowDiagnosisStatusENUM.COMPLETED },
        order: { standardFields: { createdDate: 'DESC' } },
      });
    });

    it('404s when the run does not exist in this org at all (no flowId to resolve a fallback with)', async () => {
      diagRead.findOne.mockResolvedValueOnce(null); // own miss
      runRead.findOne.mockResolvedValueOnce(null); // run not found

      await expect(service.getForRun('org-1', 'run-1')).rejects.toThrow(NotFoundException);
      // Never queries for a flow-latest fallback without a resolved flowId.
      expect(diagRead.findOne).toHaveBeenCalledTimes(1);
    });

    it('org isolation: a run belonging to a different org 404s (NotFound, not Forbidden) — the org-scoped run lookup simply misses', async () => {
      diagRead.findOne.mockResolvedValueOnce(null);
      runRead.findOne.mockResolvedValueOnce(null); // foreign-org run never matches the org-scoped WHERE

      await expect(service.getForRun('org-attacker', 'run-1')).rejects.toThrow(NotFoundException);
      expect(runRead.findOne).toHaveBeenCalledWith({ where: { flowRunId: 'run-1', organizationId: 'org-attacker' }, select: { flowId: true, status: true, error: true } });
    });

    it('own-row lookup is org-scoped — a same-flowRunId row in a different org is invisible', async () => {
      diagRead.findOne.mockResolvedValueOnce(null); // own miss (org-scoped where excludes the foreign-org row)
      runRead.findOne.mockResolvedValueOnce(null);

      await expect(service.getForRun('org-victim', 'run-shared-id')).rejects.toThrow(NotFoundException);
      expect(diagRead.findOne).toHaveBeenCalledWith({
        where: { organizationId: 'org-victim', flowRunId: 'run-shared-id' },
        order: { standardFields: { createdDate: 'DESC' } },
      });
    });
  });

  describe('the diagnosis of another run (svc half of web-010-01)', () => {
    const error = { type: 'HttpError', message: 'Request 42 failed' };
    const failing = { vertexId: 'v1', componentId: 'core.http', status: VertexResultStatusENUM.FAILED, error: { code: 'HTTP_500' } };
    const errorSignature = signatureOfRun(error, [failing] as never)!;
    const find = (run: Partial<FlowRun>, rows: Partial<FlowDiagnosis>[]) => {
      vertexResults.findByRunId.mockResolvedValue([failing, { ...failing, vertexId: 'v2', status: VertexResultStatusENUM.BUILT }]);
      runRead.findOne.mockResolvedValue({ flowId: 'flow-1', ...run } as FlowRun);
      diagRead.findOne.mockImplementation((options) => {
        const where = options.where as Partial<FlowDiagnosis>;
        return Promise.resolve(where.flowRunId ? null : (rows.map((r) => makeDiagnosis(r)).find((r) => !where.errorSignature || r.errorSignature === where.errorSignature) ?? null));
      });
      return service.getForRun('org-1', 'run-1');
    };
    const other = { diagnosisId: 'newest', errorSignature: 'another' };
    const same = { diagnosisId: 'same', errorSignature };

    it.each([RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT])('is that of the same error if there is one, and says so (%s)', async (status) => {
      await expect(find({ status, error: { ...error, message: 'Request 7 failed' } }, [other, same])).resolves.toMatchObject({ relation: 'LATEST_FOR_FLOW', isSameError: true, diagnosis: { diagnosisId: 'same' } });
    });

    it('is the latest of the flow otherwise, and says that it is about another error', async () => {
      await expect(find({ status: RunStatusENUM.FAILED, error }, [other])).resolves.toMatchObject({ isSameError: false, diagnosis: { diagnosisId: 'newest' } });
    });

    it('is not said to be about the error of a run that has none', async () => {
      await expect(find({ status: RunStatusENUM.SUCCEEDED, error: null }, [other, same])).resolves.toMatchObject({ isSameError: false });
      expect(vertexResults.findByRunId).not.toHaveBeenCalled();
    });
  });

  describe('listForFlow', () => {
    it('defaults limit to 10 when omitted', async () => {
      diagRead.find.mockResolvedValueOnce([]);
      await service.listForFlow('org-1', 'flow-1', undefined);
      expect(diagRead.find).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', flowId: 'flow-1' },
        order: { standardFields: { createdDate: 'DESC' } },
        take: 10,
      });
    });

    it('clamps a limit above 50 down to 50', async () => {
      diagRead.find.mockResolvedValueOnce([]);
      await service.listForFlow('org-1', 'flow-1', 999);
      expect(diagRead.find).toHaveBeenCalledWith(expect.objectContaining({ take: 50 }));
    });

    it('clamps a zero limit up to 1', async () => {
      diagRead.find.mockResolvedValueOnce([]);
      await service.listForFlow('org-1', 'flow-1', 0);
      expect(diagRead.find).toHaveBeenCalledWith(expect.objectContaining({ take: 1 }));
    });

    it('clamps a negative limit up to 1', async () => {
      diagRead.find.mockResolvedValueOnce([]);
      await service.listForFlow('org-1', 'flow-1', -5);
      expect(diagRead.find).toHaveBeenCalledWith(expect.objectContaining({ take: 1 }));
    });

    it('passes a valid in-range limit through unchanged', async () => {
      diagRead.find.mockResolvedValueOnce([]);
      await service.listForFlow('org-1', 'flow-1', 25);
      expect(diagRead.find).toHaveBeenCalledWith(expect.objectContaining({ take: 25 }));
    });

    it('non-finite limit (defensive — DTO would normally reject this) falls back to the default 10', async () => {
      diagRead.find.mockResolvedValueOnce([]);
      await service.listForFlow('org-1', 'flow-1', Number.NaN);
      expect(diagRead.find).toHaveBeenCalledWith(expect.objectContaining({ take: 10 }));
    });

    it('org-scopes the query', async () => {
      diagRead.find.mockResolvedValueOnce([]);
      await service.listForFlow('org-abc', 'flow-xyz', 5);
      expect(diagRead.find).toHaveBeenCalledWith({
        where: { organizationId: 'org-abc', flowId: 'flow-xyz' },
        order: { standardFields: { createdDate: 'DESC' } },
        take: 5,
      });
    });
  });
});
