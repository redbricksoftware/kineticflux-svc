import type { Repository } from 'typeorm';
import type { Flow } from '@kineticflux/shared-dto';
import { UsageSourceENUM } from '@kineticflux/shared-dto/enums/usageSource.enum';
import { TopFlowsEnrichmentService } from './topFlowsEnrichment.service.js';

describe('TopFlowsEnrichmentService', () => {
  const orgA = '11111111-1111-1111-1111-111111111111';
  const findBy = jest.fn();
  const svc = new TopFlowsEnrichmentService({ findBy } as unknown as Repository<Flow>);
  const row = (flowId: string, llmCreditsMicro: string) => ({ flowId, runCount: '1000', totalCostCents: '7', totalCreditsMicro: llmCreditsMicro, llmCreditsMicro, flowComputeCreditsMicro: '0' });
  const response = (items: ReturnType<typeof row>[]) => ({ items, from: 'F', to: 'T', limit: 5, sources: [UsageSourceENUM.LLM, UsageSourceENUM.FLOW_COMPUTE] });

  beforeEach(() => findBy.mockReset());

  it('asks for no names when there are no flows', async () => {
    expect(await svc.enrich(orgA, response([]))).toEqual(response([]));
    expect(findBy).not.toHaveBeenCalled();
  });

  // The figures are strings beyond Number.MAX_SAFE_INTEGER and must come out as they came in.
  it('adds the names and leaves the figures and the order of token-svc as they are', async () => {
    findBy.mockResolvedValue([
      { flowId: 'flowB', name: 'B' },
      { flowId: 'flowA', name: 'A' },
    ]);
    const items = [row('flowA', '9007199254740993'), row('flowB', '1')];
    expect(await svc.enrich(orgA, response(items))).toEqual({
      ...response([]),
      items: [
        { ...items[0], flowName: 'A' },
        { ...items[1], flowName: 'B' },
      ],
    });
    expect(findBy).toHaveBeenCalledWith(expect.objectContaining({ organizationId: orgA }));
  });

  it('keeps a flow that was deleted, without a name', async () => {
    findBy.mockResolvedValue([]);
    expect((await svc.enrich(orgA, response([row('flowA', '1')]))).items).toEqual([{ ...row('flowA', '1'), flowName: null }]);
  });
});
