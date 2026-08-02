import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun, Flow } from '@kineticflux/shared-dto';
import { UsageSourceENUM } from '@kineticflux/shared-dto/enums/usageSource.enum';
import { TopFlowsEnrichmentService } from './topFlowsEnrichment.service.js';

describe('TopFlowsEnrichmentService', () => {
  let svc: TopFlowsEnrichmentService;
  const flowRunRepo = { findBy: jest.fn() };
  const flowRepo = { findBy: jest.fn() };

  const orgA = '11111111-1111-1111-1111-111111111111';

  beforeEach(async () => {
    jest.clearAllMocks();
    const module = await Test.createTestingModule({
      providers: [TopFlowsEnrichmentService, { provide: getRepositoryToken(FlowRun, 'read'), useValue: flowRunRepo }, { provide: getRepositoryToken(Flow, 'read'), useValue: flowRepo }],
    }).compile();
    svc = module.get(TopFlowsEnrichmentService);
  });

  // Case 1
  it('empty token-svc response → empty enriched response', async () => {
    const r = await svc.enrich(orgA, { items: [], from: 'F', to: 'T', limit: 5 }, 5);
    expect(r.items).toEqual([]);
    expect(flowRunRepo.findBy).not.toHaveBeenCalled();
    expect(flowRepo.findBy).not.toHaveBeenCalled();
  });

  // Case 2
  it('all flowRunIds resolve → enriched with names, sorted by cost', async () => {
    flowRunRepo.findBy.mockResolvedValueOnce([
      { flowRunId: 'run1', flowId: 'flowA', organizationId: orgA },
      { flowRunId: 'run2', flowId: 'flowB', organizationId: orgA },
    ]);
    flowRepo.findBy.mockResolvedValueOnce([
      { flowId: 'flowA', name: 'Lead enrichment' },
      { flowId: 'flowB', name: 'Slack digest' },
    ]);
    const r = await svc.enrich(
      orgA,
      {
        items: [
          { key: 'run1', totalCostCents: '4000', eventCount: '10' },
          { key: 'run2', totalCostCents: '1000', eventCount: '5' },
        ],
        from: 'F',
        to: 'T',
        limit: 20,
      },
      5,
    );
    expect(r.items).toEqual([expect.objectContaining({ flowId: 'flowA', flowName: 'Lead enrichment', totalCostCents: '4000', runCount: '1' }), expect.objectContaining({ flowId: 'flowB', flowName: 'Slack digest', totalCostCents: '1000', runCount: '1' })]);
  });

  // Case 3
  it('one parent Flow row was deleted → flowName: null, run still included', async () => {
    flowRunRepo.findBy.mockResolvedValueOnce([{ flowRunId: 'run1', flowId: 'flowA', organizationId: orgA }]);
    flowRepo.findBy.mockResolvedValueOnce([]); // flowA deleted
    const r = await svc.enrich(
      orgA,
      {
        items: [{ key: 'run1', totalCostCents: '500', eventCount: '3' }],
        from: 'F',
        to: 'T',
        limit: 20,
      },
      5,
    );
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toEqual(expect.objectContaining({ flowId: 'flowA', flowName: null }));
  });

  // Case 4
  it('two flowRunIds sharing one flowId are re-aggregated', async () => {
    flowRunRepo.findBy.mockResolvedValueOnce([
      { flowRunId: 'run1', flowId: 'flowA', organizationId: orgA },
      { flowRunId: 'run2', flowId: 'flowA', organizationId: orgA },
    ]);
    flowRepo.findBy.mockResolvedValueOnce([{ flowId: 'flowA', name: 'Lead enrichment' }]);
    const r = await svc.enrich(
      orgA,
      {
        items: [
          { key: 'run1', totalCostCents: '300', eventCount: '2' },
          { key: 'run2', totalCostCents: '700', eventCount: '5' },
        ],
        from: 'F',
        to: 'T',
        limit: 20,
      },
      5,
    );
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toEqual(expect.objectContaining({ flowId: 'flowA', totalCostCents: '1000', runCount: '2' }));
  });

  // Case 5
  it('cross-org flowRunId filtered out by org-scoped findBy', async () => {
    flowRunRepo.findBy.mockResolvedValueOnce([]); // org filter excludes it
    flowRepo.findBy.mockResolvedValueOnce([]);
    const r = await svc.enrich(
      orgA,
      {
        items: [{ key: 'leakedRunFromOrgB', totalCostCents: '999', eventCount: '1' }],
        from: 'F',
        to: 'T',
        limit: 20,
      },
      5,
    );
    expect(r.items).toEqual([]);
    // Verify the findBy call carried organizationId
    expect(flowRunRepo.findBy).toHaveBeenCalledWith(expect.objectContaining({ organizationId: orgA }));
  });

  // Case 6
  it('respects topN after re-aggregation', async () => {
    flowRunRepo.findBy.mockResolvedValueOnce([
      { flowRunId: 'r1', flowId: 'flowA', organizationId: orgA },
      { flowRunId: 'r2', flowId: 'flowB', organizationId: orgA },
      { flowRunId: 'r3', flowId: 'flowC', organizationId: orgA },
    ]);
    flowRepo.findBy.mockResolvedValueOnce([
      { flowId: 'flowA', name: 'A' },
      { flowId: 'flowB', name: 'B' },
      { flowId: 'flowC', name: 'C' },
    ]);
    const r = await svc.enrich(
      orgA,
      {
        items: [
          { key: 'r1', totalCostCents: '100', eventCount: '1' },
          { key: 'r2', totalCostCents: '500', eventCount: '2' },
          { key: 'r3', totalCostCents: '300', eventCount: '1' },
        ],
        from: 'F',
        to: 'T',
        limit: 20,
      },
      2,
    );
    expect(r.items).toHaveLength(2);
    expect(r.items[0].flowId).toBe('flowB'); // highest
    expect(r.items[1].flowId).toBe('flowC');
  });

  /**
   * FLUX-UX-2: token-svc now ranks flow RUNS by credits across both meters;
   * this service re-aggregates those runs into FLOWS, so it has to add and rank
   * in the same denomination or it would undo the fix on the way out.
   */
  describe('credit re-aggregation (FLUX-UX-2)', () => {
    it('sums LLM and flow-compute credits per flow and totals them exactly', async () => {
      flowRunRepo.findBy.mockResolvedValueOnce([
        { flowRunId: 'run1', flowId: 'flowA', organizationId: orgA },
        { flowRunId: 'run2', flowId: 'flowA', organizationId: orgA },
      ]);
      flowRepo.findBy.mockResolvedValueOnce([{ flowId: 'flowA', name: 'Lead enrichment' }]);
      const r = await svc.enrich(
        orgA,
        {
          items: [
            { key: 'run1', totalCostCents: '300', eventCount: '2', llmCreditsMicro: '1000000', flowComputeCreditsMicro: '2000000', totalCreditsMicro: '3000000' },
            { key: 'run2', totalCostCents: '700', eventCount: '5', llmCreditsMicro: '500000', flowComputeCreditsMicro: '1500000', totalCreditsMicro: '2000000' },
          ],
          from: 'F',
          to: 'T',
          limit: 20,
          sources: [UsageSourceENUM.LLM, UsageSourceENUM.FLOW_COMPUTE],
        },
        5,
      );
      expect(r.items).toHaveLength(1);
      expect(r.items[0]).toEqual(
        expect.objectContaining({
          flowId: 'flowA',
          totalCostCents: '1000',
          runCount: '2',
          llmCreditsMicro: '1500000',
          flowComputeCreditsMicro: '3500000',
          totalCreditsMicro: '5000000',
        }),
      );
      expect(r.sources).toEqual([UsageSourceENUM.LLM, UsageSourceENUM.FLOW_COMPUTE]);
    });

    it('ranks by credits, so a flow whose runs only charge compute time outranks a cents-heavy LLM flow', async () => {
      flowRunRepo.findBy.mockResolvedValueOnce([
        { flowRunId: 'run1', flowId: 'flowLlm', organizationId: orgA },
        { flowRunId: 'run2', flowId: 'flowCompute', organizationId: orgA },
      ]);
      flowRepo.findBy.mockResolvedValueOnce([
        { flowId: 'flowLlm', name: 'Expensive LLM flow' },
        { flowId: 'flowCompute', name: 'Long-running ETL' },
      ]);
      const r = await svc.enrich(
        orgA,
        {
          items: [
            { key: 'run1', totalCostCents: '100000', eventCount: '9', llmCreditsMicro: '1000000', flowComputeCreditsMicro: '0', totalCreditsMicro: '1000000' },
            { key: 'run2', totalCostCents: '0', eventCount: '0', llmCreditsMicro: '0', flowComputeCreditsMicro: '5000000', totalCreditsMicro: '5000000' },
          ],
          from: 'F',
          to: 'T',
          limit: 20,
        },
        5,
      );
      expect(r.items.map((i) => i.flowId)).toEqual(['flowCompute', 'flowLlm']);
    });

    /**
     * Negative control on the bigint path. web `f99e0970` fixed this exact
     * float-narrowing class in CreditMeter: micro-credit values exceed
     * Number.MAX_SAFE_INTEGER, and a `Number()` round-trip anywhere in this
     * reducer would silently round the total. The two values below differ only
     * in their last digit, which no float can represent.
     */
    it('adds micro-credits beyond Number.MAX_SAFE_INTEGER without losing the low digits', async () => {
      flowRunRepo.findBy.mockResolvedValueOnce([
        { flowRunId: 'run1', flowId: 'flowA', organizationId: orgA },
        { flowRunId: 'run2', flowId: 'flowA', organizationId: orgA },
      ]);
      flowRepo.findBy.mockResolvedValueOnce([{ flowId: 'flowA', name: 'A' }]);
      const r = await svc.enrich(
        orgA,
        {
          items: [
            { key: 'run1', totalCostCents: '0', eventCount: '0', llmCreditsMicro: '9007199254740993', flowComputeCreditsMicro: '0' },
            { key: 'run2', totalCostCents: '0', eventCount: '0', llmCreditsMicro: '1', flowComputeCreditsMicro: '0' },
          ],
          from: 'F',
          to: 'T',
          limit: 20,
        },
        5,
      );
      expect(r.items[0].llmCreditsMicro).toBe('9007199254740994');
      expect(r.items[0].totalCreditsMicro).toBe('9007199254740994');
    });

    it('treats missing credit fields as zero rather than throwing, and keeps the cents ordering', async () => {
      flowRunRepo.findBy.mockResolvedValueOnce([
        { flowRunId: 'run1', flowId: 'flowA', organizationId: orgA },
        { flowRunId: 'run2', flowId: 'flowB', organizationId: orgA },
      ]);
      flowRepo.findBy.mockResolvedValueOnce([
        { flowId: 'flowA', name: 'A' },
        { flowId: 'flowB', name: 'B' },
      ]);
      // A token-svc that predates the credit fields — BigInt(undefined) throws,
      // so the reducer must coerce rather than pass it straight through.
      const r = await svc.enrich(
        orgA,
        {
          items: [
            { key: 'run1', totalCostCents: '100', eventCount: '1' },
            { key: 'run2', totalCostCents: '900', eventCount: '1' },
          ],
          from: 'F',
          to: 'T',
          limit: 20,
        },
        5,
      );
      expect(r.items.map((i) => i.flowId)).toEqual(['flowB', 'flowA']);
      expect(r.items[0].totalCreditsMicro).toBe('0');
      expect(r.sources).toBeUndefined();
    });
  });
});
