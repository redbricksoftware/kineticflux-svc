import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Flow, FlowDiagnosis, FlowRun, FlowRunKindENUM, FlowVersion, RunStatusENUM } from '@kineticflux/shared-dto';
import { Repository, SelectQueryBuilder } from 'typeorm';
import { RunsQueryService } from './runsQuery.service.js';

describe('RunsQueryService', () => {
  let service: RunsQueryService;
  let runsReadRepo: jest.Mocked<Pick<Repository<FlowRun>, 'findOne' | 'createQueryBuilder' | 'query'>>;
  let flowReadRepo: jest.Mocked<Pick<Repository<Flow>, 'findOne'>>;
  let flowVersionReadRepo: jest.Mocked<Pick<Repository<FlowVersion>, 'findOne'>>;
  let diagnosisReadRepo: jest.Mocked<Pick<Repository<FlowDiagnosis>, 'query'>>;

  beforeEach(async () => {
    runsReadRepo = { findOne: jest.fn(), createQueryBuilder: jest.fn(), query: jest.fn().mockResolvedValue([]) };
    flowReadRepo = { findOne: jest.fn() };
    flowVersionReadRepo = { findOne: jest.fn() };
    diagnosisReadRepo = { query: jest.fn().mockResolvedValue([]) };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        RunsQueryService,
        {
          provide: getRepositoryToken(FlowRun, 'read'),
          useValue: runsReadRepo,
        },
        {
          provide: getRepositoryToken(Flow, 'read'),
          useValue: flowReadRepo,
        },
        {
          provide: getRepositoryToken(FlowVersion, 'read'),
          useValue: flowVersionReadRepo,
        },
        {
          provide: getRepositoryToken(FlowDiagnosis, 'read'),
          useValue: diagnosisReadRepo,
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
    leftJoin: jest.Mock;
    addSelect: jest.Mock;
    getOne: jest.Mock<Promise<FlowRun | null>, []>;
  };
  function makeGetQb(row: FlowRun | null): GetQbMock {
    return {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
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
    for (const col of ['run.flowSnapshot', 'run.result', 'run.seedOutputs', 'run.vertexConfigHashes', 'flowVersion.versionNumber']) {
      expect(added).toContain(col);
    }
    expect(out.flowRunId).toBe('fr-1');
  });

  it('getStatus() reads neither the graph nor the outputs (svc-097-06)', async () => {
    const findOne = jest.fn().mockResolvedValue({ flowRunId: 'fr-1', status: RunStatusENUM.FAILED, startedAt: null, finishedAt: null, error: { message: 'x' } });
    Object.assign(runsReadRepo, { findOne });
    expect(await service.getStatus('org-1', 'fr-1', { flowId: 'flow-1' })).toEqual({ flowRunId: 'fr-1', status: RunStatusENUM.FAILED, startedAt: null, finishedAt: null, hasError: true });
    expect(findOne).toHaveBeenCalledWith({ where: { flowRunId: 'fr-1', organizationId: 'org-1', flowId: 'flow-1' }, select: { flowRunId: true, status: true, startedAt: true, finishedAt: true, error: true } });
    findOne.mockResolvedValue(null);
    await expect(service.getStatus('org-x', 'fr-1')).rejects.toThrow(NotFoundException);
  });

  it('get() throws NotFound when the row is in a different org', async () => {
    const qb = makeGetQb(null);
    runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);
    await expect(service.get('org-x', 'fr-1')).rejects.toThrow(NotFoundException);
  });

  it('get() populates flowVersionNumber from the joined flowVersion relation', async () => {
    const qb = makeGetQb({ flowRunId: 'fr-1', flowVersion: { versionNumber: 3 } } as unknown as FlowRun);
    runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);

    const out = await service.get('org-1', 'fr-1');
    expect(out.flowVersionNumber).toBe(3);
  });

  it('get() leaves flowVersionNumber undefined when flowVersion relation is null', async () => {
    const qb = makeGetQb({ flowRunId: 'fr-1', flowVersion: null } as unknown as FlowRun);
    runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);

    const out = await service.get('org-1', 'fr-1');
    expect(out.flowVersionNumber).toBeUndefined();
  });

  it('get() without includeRerunOptions performs no Flow/FlowVersion lookups and leaves rerunOptions undefined (MCP poll hot path)', async () => {
    const qb = makeGetQb({ flowRunId: 'fr-1', flowId: 'flow-1' } as unknown as FlowRun);
    runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);

    const out = await service.get('org-1', 'fr-1');

    expect(flowReadRepo.findOne).not.toHaveBeenCalled();
    expect(flowVersionReadRepo.findOne).not.toHaveBeenCalled();
    expect(out.rerunOptions).toBeUndefined();
  });

  it('get() with includeRerunOptions: false performs no Flow/FlowVersion lookups', async () => {
    const qb = makeGetQb({ flowRunId: 'fr-1', flowId: 'flow-1' } as unknown as FlowRun);
    runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);

    const out = await service.get('org-1', 'fr-1', { includeRerunOptions: false });

    expect(flowReadRepo.findOne).not.toHaveBeenCalled();
    expect(flowVersionReadRepo.findOne).not.toHaveBeenCalled();
    expect(out.rerunOptions).toBeUndefined();
  });

  describe('get() rerunOptions preflight (spec D7)', () => {
    // Callable-flow-shaped snapshot so findFlowInputTriggerVertexId resolves the
    // trigger vertex id and hasStoredInputs can tell the vertex-keyed wrapper
    // apart from an unrelated single-key payload.
    function makeRow(overrides: Partial<FlowRun> = {}): FlowRun {
      return {
        flowRunId: 'fr-1',
        flowId: 'flow-1',
        status: RunStatusENUM.SUCCEEDED,
        kind: FlowRunKindENUM.FULL,
        flowVersionId: 'fv-1',
        inputs: { trig: { a: 1 } },
        flowSnapshot: { nodes: [{ id: 'trig', data: { componentId: 'generic.flow_input_trigger' } }], edges: [] },
        flowVersion: null,
        ...overrides,
      } as unknown as FlowRun;
    }

    function mockFlow(overrides: { publishedVersionId?: string | null; deletedDate?: Date | null } = {}) {
      flowReadRepo.findOne.mockResolvedValueOnce({
        flowId: 'flow-1',
        // 'in' check (not ??) so an explicit publishedVersionId: null override isn't
        // clobbered back to the 'fv-1' default by nullish coalescing.
        publishedVersionId: 'publishedVersionId' in overrides ? overrides.publishedVersionId : 'fv-1',
        standardFields: { deletedDate: overrides.deletedDate ?? null },
      } as unknown as Flow);
    }

    function mockVersion(flowVersionId: string, flowInterface: unknown = null) {
      flowVersionReadRepo.findOne.mockResolvedValueOnce({ flowVersionId, flowInterface } as unknown as FlowVersion);
    }

    it('SUCCEEDED FULL run, flow live+published, versions match → full rerunnable options', async () => {
      const qb = makeGetQb(makeRow());
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);
      mockFlow({ publishedVersionId: 'fv-1' });
      mockVersion('fv-1', { callable: true, inputs: [], outputs: [], hash: 'h' });

      const out = await service.get('org-1', 'fr-1', { includeRerunOptions: true });

      expect(out.rerunOptions).toEqual({
        rerunnable: true,
        hasOriginalInputs: true,
        flowRequiresInput: false,
        flowRequiresInputOriginal: false,
        versionDiffers: false,
        flowDeleted: false,
        flowPublished: true,
      });
    });

    it('says what compute the run is charged for, and for which attempts (svc-986-03)', async () => {
      const computeAttempts = [
        { attempt: 1, ms: 10_000 },
        { attempt: 2, ms: 60_000 },
        { attempt: 3, ms: 90_000, lost: true, free: true },
      ];
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(makeGetQb(makeRow()) as unknown as SelectQueryBuilder<FlowRun>);
      runsReadRepo.query.mockResolvedValueOnce([{ computeAttempts }]);
      mockFlow();
      mockVersion('fv-1');

      expect(await service.get('org-1', 'fr-1', { includeRerunOptions: true })).toMatchObject({ billableComputeMs: 60_000, computeAttempts });
      expect(runsReadRepo.query).toHaveBeenCalledWith(expect.stringContaining('"organizationId" = $2'), ['fr-1', 'org-1']);
    });

    it('RUNNING run → rerunnable false', async () => {
      const qb = makeGetQb(makeRow({ status: RunStatusENUM.RUNNING }));
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);
      mockFlow();
      mockVersion('fv-1');

      const out = await service.get('org-1', 'fr-1', { includeRerunOptions: true });
      expect(out.rerunOptions?.rerunnable).toBe(false);
    });

    it('PARTIAL run → rerunnable false', async () => {
      const qb = makeGetQb(makeRow({ kind: FlowRunKindENUM.PARTIAL }));
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);
      mockFlow();
      mockVersion('fv-1');

      const out = await service.get('org-1', 'fr-1', { includeRerunOptions: true });
      expect(out.rerunOptions?.rerunnable).toBe(false);
    });

    it('flow soft-deleted → rerunnable false, flowDeleted true', async () => {
      const qb = makeGetQb(makeRow());
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);
      mockFlow({ deletedDate: new Date('2026-01-01T00:00:00.000Z') });
      mockVersion('fv-1');

      const out = await service.get('org-1', 'fr-1', { includeRerunOptions: true });
      expect(out.rerunOptions?.rerunnable).toBe(false);
      expect(out.rerunOptions?.flowDeleted).toBe(true);
    });

    it('flow row absent from the (withDeleted) lookup → flowDeleted true', async () => {
      const qb = makeGetQb(makeRow());
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);
      flowReadRepo.findOne.mockResolvedValueOnce(null);

      const out = await service.get('org-1', 'fr-1', { includeRerunOptions: true });
      expect(out.rerunOptions?.flowDeleted).toBe(true);
      expect(out.rerunOptions?.rerunnable).toBe(false);
    });

    it('flowVersionId !== publishedVersionId → versionDiffers true', async () => {
      const qb = makeGetQb(makeRow({ flowVersionId: 'fv-old' }));
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);
      mockFlow({ publishedVersionId: 'fv-new' });
      // Two distinct versions now (versionDiffers) → two FlowVersion fetches:
      // the original (row.flowVersionId), then the published one.
      mockVersion('fv-old', { callable: true, inputs: [], outputs: [], hash: 'h' });
      mockVersion('fv-new', { callable: true, inputs: [], outputs: [], hash: 'h' });

      const out = await service.get('org-1', 'fr-1', { includeRerunOptions: true });
      expect(out.rerunOptions?.versionDiffers).toBe(true);
    });

    it('published-and-original differ: flowRequiresInput reflects the PUBLISHED interface, flowRequiresInputOriginal reflects the ORIGINAL interface (over-offer guard)', async () => {
      // The flow evolved to no longer require input, but this run's OWN version
      // still did — versionMode=ORIGINAL + inputMode=NONE would still 409
      // FLOW_REQUIRES_INPUT server-side (RunsRerunService checks the ORIGINAL
      // version's interface for that combo), so the client needs BOTH flags
      // to avoid offering an action the server would reject.
      const qb = makeGetQb(makeRow({ flowVersionId: 'fv-old' }));
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);
      mockFlow({ publishedVersionId: 'fv-new' });
      mockVersion('fv-old', { callable: true, inputs: [{ name: 'x', type: 'STRING', required: true }], outputs: [], hash: 'h' });
      mockVersion('fv-new', { callable: true, inputs: [], outputs: [], hash: 'h' });

      const out = await service.get('org-1', 'fr-1', { includeRerunOptions: true });

      expect(flowVersionReadRepo.findOne).toHaveBeenCalledTimes(2);
      expect(flowVersionReadRepo.findOne).toHaveBeenNthCalledWith(1, { where: { flowVersionId: 'fv-old', organizationId: 'org-1' }, select: { flowVersionId: true, flowInterface: true } });
      expect(flowVersionReadRepo.findOne).toHaveBeenNthCalledWith(2, { where: { flowVersionId: 'fv-new', organizationId: 'org-1' }, select: { flowVersionId: true, flowInterface: true } });
      expect(out.rerunOptions?.flowRequiresInput).toBe(false);
      expect(out.rerunOptions?.flowRequiresInputOriginal).toBe(true);
    });

    it('flowVersionId === publishedVersionId: single FlowVersion fetch reused for both flowRequiresInput and flowRequiresInputOriginal', async () => {
      const qb = makeGetQb(makeRow());
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);
      mockFlow({ publishedVersionId: 'fv-1' });
      mockVersion('fv-1', { callable: true, inputs: [{ name: 'x', type: 'STRING', required: true }], outputs: [], hash: 'h' });

      const out = await service.get('org-1', 'fr-1', { includeRerunOptions: true });

      expect(flowVersionReadRepo.findOne).toHaveBeenCalledTimes(1);
      expect(out.rerunOptions?.flowRequiresInput).toBe(true);
      expect(out.rerunOptions?.flowRequiresInputOriginal).toBe(true);
    });

    it('publishedVersionId null → flowPublished false, versionDiffers true', async () => {
      const qb = makeGetQb(makeRow());
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);
      mockFlow({ publishedVersionId: null });
      mockVersion('fv-1');

      const out = await service.get('org-1', 'fr-1', { includeRerunOptions: true });
      expect(out.rerunOptions?.flowPublished).toBe(false);
      expect(out.rerunOptions?.versionDiffers).toBe(true);
    });

    it('unpublished flow: flowRequiresInput reflects the ORIGINAL version interface (only runnable mode is versionMode=ORIGINAL)', async () => {
      const qb = makeGetQb(makeRow({ flowVersionId: 'fv-orig' }));
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);
      mockFlow({ publishedVersionId: null });
      mockVersion('fv-orig', { callable: true, inputs: [{ name: 'x', type: 'STRING', required: true }], outputs: [], hash: 'h' });

      const out = await service.get('org-1', 'fr-1', { includeRerunOptions: true });

      expect(flowVersionReadRepo.findOne).toHaveBeenCalledTimes(1);
      expect(flowVersionReadRepo.findOne).toHaveBeenCalledWith({ where: { flowVersionId: 'fv-orig', organizationId: 'org-1' }, select: { flowVersionId: true, flowInterface: true } });
      expect(out.rerunOptions?.flowPublished).toBe(false);
      expect(out.rerunOptions?.flowRequiresInput).toBe(true);
      expect(out.rerunOptions?.flowRequiresInputOriginal).toBe(true);
    });

    it('unpublished flow with no original flowVersionId → flowRequiresInput and flowRequiresInputOriginal both false (no interface to consult)', async () => {
      const qb = makeGetQb(makeRow({ flowVersionId: null }));
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);
      mockFlow({ publishedVersionId: null });

      const out = await service.get('org-1', 'fr-1', { includeRerunOptions: true });
      expect(flowVersionReadRepo.findOne).not.toHaveBeenCalled();
      expect(out.rerunOptions?.flowRequiresInput).toBe(false);
      expect(out.rerunOptions?.flowRequiresInputOriginal).toBe(false);
    });

    it('no stored inputs → hasOriginalInputs false', async () => {
      const qb = makeGetQb(makeRow({ inputs: {} }));
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);
      mockFlow();
      mockVersion('fv-1');

      const out = await service.get('org-1', 'fr-1', { includeRerunOptions: true });
      expect(out.rerunOptions?.hasOriginalInputs).toBe(false);
    });

    it('S3-offloaded inputs (real offload-marker shape) → hasOriginalInputs true', async () => {
      const qb = makeGetQb(makeRow({ inputs: { trig: { $ref: 's3://bucket/flow-run-inputs/fr-1.json', sizeBytes: 123 } } }));
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);
      mockFlow();
      mockVersion('fv-1');

      const out = await service.get('org-1', 'fr-1', { includeRerunOptions: true });
      expect(out.rerunOptions?.hasOriginalInputs).toBe(true);
    });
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
    expect(projected).toContain('run.unpricedCallCount');
    // Heavy jsonb columns are NOT shipped on the list page.
    for (const heavy of ['run.inputs', 'run.flowSnapshot', 'run.result', 'run.vertexConfigHashes', 'run.seedOutputs', 'run.error']) {
      expect(projected).not.toContain(heavy);
    }
    // rootFlowRunId is needed for the chainCount grouping (spec D4).
    expect(projected).toContain('run.rootFlowRunId');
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

  describe('list() chainCount (spec D4)', () => {
    // Separate mock shape from ListQbMock — the chainCount grouped query uses
    // select/addSelect/where/andWhere/groupBy/getRawMany, not the paginated
    // select/andWhere/orderBy/take/skip/getMany shape of the main list query.
    type ChainCountQbMock = {
      select: jest.Mock<unknown, [string, string?]>;
      addSelect: jest.Mock<unknown, [string, string?]>;
      where: jest.Mock<unknown, [string, Record<string, unknown>?]>;
      andWhere: jest.Mock<unknown, [string, Record<string, unknown>?]>;
      groupBy: jest.Mock<unknown, [string]>;
      getRawMany: jest.Mock<Promise<{ root: string; n: string }[]>, []>;
    };
    function makeChainCountQb(rawRows: { root: string; n: string }[]): ChainCountQbMock {
      return {
        select: jest.fn<unknown, [string, string?]>().mockReturnThis(),
        addSelect: jest.fn<unknown, [string, string?]>().mockReturnThis(),
        where: jest.fn<unknown, [string, Record<string, unknown>?]>().mockReturnThis(),
        andWhere: jest.fn<unknown, [string, Record<string, unknown>?]>().mockReturnThis(),
        groupBy: jest.fn<unknown, [string]>().mockReturnThis(),
        getRawMany: jest.fn<Promise<{ root: string; n: string }[]>, []>().mockResolvedValue(rawRows),
      };
    }

    it('a chained pair both report the chain total; a chainless row reports 1', async () => {
      const rowA = { flowRunId: 'A', rootFlowRunId: null } as unknown as FlowRun; // chain root
      const rowB = { flowRunId: 'B', rootFlowRunId: 'A' } as unknown as FlowRun; // rerun of A
      const rowC = { flowRunId: 'C', rootFlowRunId: null } as unknown as FlowRun; // chainless

      const listQb = makeListQb();
      listQb.getMany.mockResolvedValueOnce([rowA, rowB, rowC]);
      const countsQb = makeChainCountQb([
        { root: 'A', n: '2' },
        { root: 'C', n: '1' },
      ]);
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(listQb as unknown as SelectQueryBuilder<FlowRun>).mockReturnValueOnce(countsQb as unknown as SelectQueryBuilder<FlowRun>);

      const result = await service.list('org-1', {});

      const byId = new Map(result.map((r) => [r.flowRunId, r]));
      expect(byId.get('A')?.chainCount).toBe(2);
      expect(byId.get('B')?.chainCount).toBe(2);
      expect(byId.get('C')?.chainCount).toBe(1);
      // Grouped query org-scopes and constrains to the page's distinct roots.
      expect(countsQb.where).toHaveBeenCalledWith('run.organizationId = :orgId', { orgId: 'org-1' });
      // Query-construction pins (not just the stubbed getRawMany result): the
      // roots array passed to the IN(...) clause must be the DEDUPED set keyed
      // by `rootFlowRunId ?? flowRunId` — B's root collapses into A's, so a
      // regression that drops the `?? r.flowRunId` fallback (leaving `null` in
      // the array) or that stops deduping would be caught here even though the
      // getRawMany stub above would silently paper over it.
      expect(countsQb.andWhere).toHaveBeenCalledWith('(run.rootFlowRunId IN (:...roots) OR run.flowRunId IN (:...roots))', { roots: ['A', 'C'] });
      // The select/groupBy grouping key must be the SAME COALESCE expression the
      // mapping loop reads back via `root` — a mismatch here would silently
      // fragment the grouping (each row its own group) without failing on shape.
      expect(countsQb.select).toHaveBeenCalledWith('COALESCE(run.rootFlowRunId, run.flowRunId)', 'root');
      expect(countsQb.groupBy).toHaveBeenCalledWith('COALESCE(run.rootFlowRunId, run.flowRunId)');
    });

    it('skips the grouped query entirely when the page is empty', async () => {
      const listQb = makeListQb(); // getMany defaults to []
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(listQb as unknown as SelectQueryBuilder<FlowRun>);

      const result = await service.list('org-1', {});

      expect(result).toEqual([]);
      expect(runsReadRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
    });
  });

  describe('list() hasDiagnosis (AUTODIAG task 5)', () => {
    it('a page with one diagnosed run reports hasDiagnosis:true for that row and false for the rest, via ONE grouped query', async () => {
      const rowA = { flowRunId: 'A', rootFlowRunId: null } as unknown as FlowRun;
      const rowB = { flowRunId: 'B', rootFlowRunId: null } as unknown as FlowRun;

      const listQb = makeListQb();
      listQb.getMany.mockResolvedValueOnce([rowA, rowB]);
      // Local minimal chainCount QB stand-in — the full ChainCountQbMock type lives
      // scoped inside the sibling 'list() chainCount (spec D4)' describe block above.
      const countsQb = {
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([]),
      };
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(listQb as unknown as SelectQueryBuilder<FlowRun>).mockReturnValueOnce(countsQb as unknown as SelectQueryBuilder<FlowRun>);
      diagnosisReadRepo.query.mockResolvedValueOnce([{ flowRunId: 'A' }]);

      const result = await service.list('org-1', {});

      const byId = new Map(result.map((r) => [r.flowRunId, r]));
      expect(byId.get('A')?.hasDiagnosis).toBe(true);
      expect(byId.get('B')?.hasDiagnosis).toBe(false);
      // Single grouped query per page, org-scoped + constrained to this page's
      // flowRunIds — not N+1 per-row lookups.
      expect(diagnosisReadRepo.query).toHaveBeenCalledTimes(1);
      expect(diagnosisReadRepo.query).toHaveBeenCalledWith('SELECT DISTINCT "flowRunId" FROM flow_diagnoses WHERE "organizationId" = $1 AND "flowRunId" = ANY($2)', ['org-1', ['A', 'B']]);
    });

    it('skips the grouped hasDiagnosis query entirely when the page is empty', async () => {
      const listQb = makeListQb(); // getMany defaults to []
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(listQb as unknown as SelectQueryBuilder<FlowRun>);

      await service.list('org-1', {});

      expect(diagnosisReadRepo.query).not.toHaveBeenCalled();
    });
  });

  describe('list() error (web-914-01)', () => {
    it('says why runs failed, without a credential that crosses the end of the text, and asks only for those (svc-953-01)', async () => {
      const key = `ghp_${'aB3dE6gH9k'.repeat(4).slice(0, 36)}`;
      const row = (flowRunId: string, status: RunStatusENUM) => ({ flowRunId, status }) as unknown as FlowRun;
      const page = [row('a', RunStatusENUM.SUCCEEDED), row('b', RunStatusENUM.FAILED), row('c', RunStatusENUM.TIMED_OUT)];
      const listQb = makeListQb();
      listQb.getMany.mockResolvedValueOnce(page);
      const chain = {
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        getRawMany: jest.fn<Promise<[]>, []>().mockResolvedValue([]),
      };
      runsReadRepo.createQueryBuilder.mockReturnValueOnce(listQb as unknown as SelectQueryBuilder<FlowRun>).mockReturnValueOnce(chain as unknown as SelectQueryBuilder<FlowRun>);
      runsReadRepo.query.mockResolvedValue([{ flowRunId: 'b', error: { type: 'E', message: `${'word '.repeat(58)}${key}` } }]);

      const out = await service.list('org-1', {});

      expect(runsReadRepo.query).toHaveBeenCalledWith(expect.stringContaining('"error"'), ['org-1', ['b', 'c']]);
      expect(out.map((r) => r.error)).toEqual([undefined, { type: 'E', message: `${'word '.repeat(58)}[REDACTED]` }, null]);
    });
  });

  it('list() says of failed runs whether they were rerun (web-916-01)', async () => {
    const row = (flowRunId: string, status: RunStatusENUM) => ({ flowRunId, status }) as unknown as FlowRun;
    const listQb = makeListQb();
    listQb.getMany.mockResolvedValueOnce([row('a', RunStatusENUM.SUCCEEDED), row('b', RunStatusENUM.FAILED), row('c', RunStatusENUM.TIMED_OUT), row('d', RunStatusENUM.CANCELLED)]);
    const chain = {
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn<Promise<[]>, []>().mockResolvedValue([]),
    };
    runsReadRepo.createQueryBuilder.mockReturnValueOnce(listQb as unknown as SelectQueryBuilder<FlowRun>).mockReturnValueOnce(chain as unknown as SelectQueryBuilder<FlowRun>);
    runsReadRepo.query.mockImplementation((sql: string) => Promise.resolve(sql.includes('"parentFlowRunId"') ? [{ flowRunId: 'b' }, { flowRunId: 'd' }] : []));

    expect((await service.list('org-1', {})).map((r) => r.wasRerun)).toEqual([undefined, true, false, true]);
  });

  describe('listFlowFilterOptions', () => {
    function makeQb(rawRows: { flowId: string; name: string; deletedAt: Date | null }[]) {
      const qb = {
        withDeleted: jest.fn().mockReturnThis(),
        innerJoin: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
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
