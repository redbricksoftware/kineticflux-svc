import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Flow, FlowRun, RunStatusENUM } from '@kineticflux/shared-dto';
import { Repository, SelectQueryBuilder } from 'typeorm';
import { RunsQueryService } from './runsQuery.service.js';

describe('RunsQueryService', () => {
  let service: RunsQueryService;
  let runsReadRepo: jest.Mocked<Pick<Repository<FlowRun>, 'findOne' | 'createQueryBuilder'>>;

  beforeEach(async () => {
    runsReadRepo = { findOne: jest.fn(), createQueryBuilder: jest.fn() };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        RunsQueryService,
        {
          provide: getRepositoryToken(FlowRun, 'read'),
          useValue: runsReadRepo,
        },
      ],
    }).compile();

    service = moduleRef.get(RunsQueryService);
  });

  // get() builds a QueryBuilder (not findOne) so it can addSelect the heavy
  // `select: false` jsonb columns back onto the detail-endpoint projection (H5).
  type GetQbMock = {
    where: jest.Mock;
    andWhere: jest.Mock;
    leftJoinAndSelect: jest.Mock;
    addSelect: jest.Mock;
    getOne: jest.Mock<Promise<FlowRun | null>, []>;
  };
  function makeGetQb(row: FlowRun | null): GetQbMock {
    return {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      getOne: jest.fn<Promise<FlowRun | null>, []>().mockResolvedValue(row),
    };
  }

  it('get() org-scopes the lookup and re-selects the heavy jsonb columns', async () => {
    const qb = makeGetQb({ flowRunId: 'fr-1' } as unknown as FlowRun);
    runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);

    const out = await service.get('org-1', 'fr-1');

    expect(qb.where).toHaveBeenCalledWith('run.flowRunId = :flowRunId', { flowRunId: 'fr-1' });
    expect(qb.andWhere).toHaveBeenCalledWith('run.organizationId = :organizationId', { organizationId: 'org-1' });
    // Detail endpoint must re-include the select:false heavy columns so the
    // response contract is unchanged from before H5.
    const added = qb.addSelect.mock.calls.flatMap((c: unknown[]) => c[0] as string[]);
    for (const col of ['run.flowSnapshot', 'run.result', 'run.seedOutputs', 'run.vertexConfigHashes']) {
      expect(added).toContain(col);
    }
    expect(out.flowRunId).toBe('fr-1');
  });

  it('get() throws NotFound when the row is in a different org', async () => {
    const qb = makeGetQb(null);
    runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);
    await expect(service.get('org-x', 'fr-1')).rejects.toThrow(NotFoundException);
  });

  it('get() populates flowVersionNumber from the joined flowVersion relation', async () => {
    const qb = makeGetQb({ flowRunId: 'fr-1', flowVersion: { versionNumber: 3 } } as unknown as FlowRun);
    runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);

    const out = (await service.get('org-1', 'fr-1')) as FlowRun & { flowVersionNumber?: number };
    expect(out.flowVersionNumber).toBe(3);
  });

  it('get() leaves flowVersionNumber undefined when flowVersion relation is null', async () => {
    const qb = makeGetQb({ flowRunId: 'fr-1', flowVersion: null } as unknown as FlowRun);
    runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);

    const out = (await service.get('org-1', 'fr-1')) as FlowRun & { flowVersionNumber?: number };
    expect(out.flowVersionNumber).toBeUndefined();
  });

  // Precisely-typed query-builder mock so `.mock.calls` is type-safe without
  // casts. The chainable methods return `this` (the mock); the bag is cast to
  // SelectQueryBuilder at the createQueryBuilder seam by each caller.
  type ListQbMock = {
    select: jest.Mock<unknown, [string[]]>;
    andWhere: jest.Mock<unknown, [string, Record<string, unknown>?]>;
    orderBy: jest.Mock<unknown, [string, ('ASC' | 'DESC')?]>;
    take: jest.Mock<unknown, [number]>;
    skip: jest.Mock<unknown, [number]>;
    getMany: jest.Mock<Promise<FlowRun[]>, []>;
  };

  function makeListQb(): ListQbMock {
    return {
      select: jest.fn<unknown, [string[]]>().mockReturnThis(),
      andWhere: jest.fn<unknown, [string, Record<string, unknown>?]>().mockReturnThis(),
      orderBy: jest.fn<unknown, [string, ('ASC' | 'DESC')?]>().mockReturnThis(),
      take: jest.fn<unknown, [number]>().mockReturnThis(),
      skip: jest.fn<unknown, [number]>().mockReturnThis(),
      getMany: jest.fn<Promise<FlowRun[]>, []>().mockResolvedValue([]),
    };
  }

  it('list() applies flowId, status, exhausted, limit, offset', async () => {
    const qb = makeListQb();
    runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);

    await service.list('org-1', {
      flowId: 'flow-1',
      status: RunStatusENUM.FAILED,
      exhausted: true,
      limit: 25,
      offset: 50,
    });

    // Order-of-andWhere matters less than that all the conditions made it on.
    const calls = (qb.andWhere as jest.Mock).mock.calls.map((c: unknown[]) => c[0]);
    expect(calls).toContain('run.organizationId = :orgId');
    expect(calls).toContain('run.flowId = :flowId');
    expect(calls).toContain('run.status = :status');
    expect(calls).toContain('run.attempt >= run.maxRetries');
    expect(qb.take).toHaveBeenCalledWith(25);
    expect(qb.skip).toHaveBeenCalledWith(50);
  });

  it('list() projects scalar columns and excludes heavy jsonb blobs', async () => {
    const qb = makeListQb();
    runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);

    await service.list('org-1', {});

    expect(qb.select).toHaveBeenCalledTimes(1);
    const projected = qb.select.mock.calls[0][0];
    // Scalars the Logs list renders are present.
    expect(projected).toContain('run.flowRunId');
    expect(projected).toContain('run.status');
    expect(projected).toContain('run.enqueuedAt');
    expect(projected).toContain('run.totalCostMicros');
    // Heavy jsonb columns are NOT shipped on the list page.
    for (const heavy of ['run.inputs', 'run.flowSnapshot', 'run.result', 'run.vertexConfigHashes', 'run.seedOutputs', 'run.error']) {
      expect(projected).not.toContain(heavy);
    }
  });

  it('list() defaults limit to 50 when omitted', async () => {
    const qb = makeListQb();
    runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);

    await service.list('org-1', {});
    expect(qb.take).toHaveBeenCalledWith(50);
    expect(qb.skip).toHaveBeenCalledWith(0);
  });

  it('list() ignores exhausted=true when status is not FAILED', async () => {
    const qb = makeListQb();
    runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);

    await service.list('org-1', {
      status: RunStatusENUM.SUCCEEDED,
      exhausted: true,
    });
    const calls = (qb.andWhere as jest.Mock).mock.calls.map((c: unknown[]) => c[0]);
    expect(calls).not.toContain('run.attempt >= run.maxRetries');
  });

  describe('listFlowFilterOptions', () => {
    function makeQb(rawRows: { flowId: string; name: string; deletedAt: Date | null }[]) {
      const qb = {
        withDeleted: jest.fn().mockReturnThis(),
        innerJoin: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        addGroupBy: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue(rawRows),
      };
      return qb;
    }

    it('returns active flows with deletedAt null', async () => {
      const qb = makeQb([{ flowId: 'f-1', name: 'Active', deletedAt: null }]);
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);

      const result = await service.listFlowFilterOptions('org-1');
      expect(result).toHaveLength(1);
      expect(result[0].flowId).toBe('f-1');
      expect(result[0].name).toBe('Active');
      expect(result[0].deletedAt).toBeNull();
    });

    it('returns deleted flows with deletedAt as a Date instance', async () => {
      const deletedDate = new Date('2024-01-15T10:00:00.000Z');
      const qb = makeQb([{ flowId: 'f-2', name: 'Deleted', deletedAt: deletedDate }]);
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);

      const result = await service.listFlowFilterOptions('org-1');
      expect(result).toHaveLength(1);
      expect(result[0].deletedAt).toBeInstanceOf(Date);
    });

    it('returns both active and deleted flows that have runs', async () => {
      const deletedDate = new Date('2024-01-15T10:00:00.000Z');
      const qb = makeQb([
        { flowId: 'f-active', name: 'Active', deletedAt: null },
        { flowId: 'f-deleted', name: 'Deleted', deletedAt: deletedDate },
      ]);
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);

      const result = await service.listFlowFilterOptions('org-1');
      const byId = new Map(result.map((o) => [o.flowId, o]));
      expect(byId.get('f-active')?.deletedAt).toBeNull();
      expect(byId.get('f-deleted')?.deletedAt).toBeInstanceOf(Date);
    });

    it('org-scopes the query via where clause with :orgId param', async () => {
      const qb = makeQb([]);
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);

      await service.listFlowFilterOptions('org-abc');

      expect(qb.where).toHaveBeenCalledWith('run.organizationId = :orgId', { orgId: 'org-abc' });
    });

    it('constrains the Flow JOIN to the same org as the run (svc-flows-runs-5 — belt-and-braces cross-org name-leak guard)', async () => {
      const qb = makeQb([]);
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);

      await service.listFlowFilterOptions('org-abc');

      const joinCondition = (qb.innerJoin.mock.calls[0] as unknown[])[2] as string;
      expect(joinCondition).toContain('flow.flowId = run.flowId');
      expect(joinCondition).toContain('flow.organizationId = run.organizationId');
    });

    it('joins against the Flow entity', async () => {
      const qb = makeQb([]);
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);

      await service.listFlowFilterOptions('org-1');

      // The first argument to innerJoin should be the Flow entity class
      const innerJoinArgs = (qb.innerJoin as jest.Mock<unknown, [unknown, ...unknown[]]>).mock.calls[0];
      expect(innerJoinArgs[0]).toBe(Flow);
    });

    it('returns empty array when no flows have runs', async () => {
      const qb = makeQb([]);
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);

      const result = await service.listFlowFilterOptions('org-1');
      expect(result).toEqual([]);
    });
  });
});
