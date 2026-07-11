/**
 * Unit tests for ServedModelService — the Flux B Task 20 per-run served-model
 * disclosure read. Mirrors TierPublicViewService's spec strategy: construct
 * the service directly against jest.fn() collaborators rather than a full
 * Nest TestingModule.
 */
import { NotFoundException } from '@nestjs/common';
import type { Repository } from 'typeorm';
import type { FlowRun } from '@kineticflux/shared-dto';
import type { ServedModelDTO } from '@kineticflux/shared-dto/tiers/servedModel.dto';
import { TierKeyENUM } from '@kineticflux/shared-dto/enums/tierKey.enum';
import { ServedModelService } from './served-model.service.js';
import type { TierOrgConfigService } from './tier-org-config.service.js';
import type { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';

const ORG_ID = '1c7ca961-89cc-4407-9945-a53d5cce15f4';
const RUN_ID = '019e1c2e-5df4-7677-9bac-bed2516120a5';

const ROWS: ServedModelDTO[] = [
  { vertexId: 'v1', tierKey: TierKeyENUM.FOCUS, tierVersion: '1.0', servedProvider: 'anthropic', servedModel: 'sonnet' },
  { vertexId: 'v1', tierKey: TierKeyENUM.FOCUS, tierVersion: '1.0', servedProvider: 'openai', servedModel: 'gpt5' },
];

function makeService(opts: { runFound?: boolean; modelDisclosure?: boolean } = {}) {
  const { runFound = true, modelDisclosure = true } = opts;
  const findOne = jest.fn().mockResolvedValue(runFound ? ({ flowRunId: RUN_ID } as FlowRun) : null);
  const runsRepo = { findOne } as unknown as Repository<FlowRun>;

  const getForOrg = jest.fn().mockResolvedValue({ providerAllowlist: [], modelDisclosure, updatedAt: null });
  const tierOrgConfig = { getForOrg } as unknown as TierOrgConfigService;

  const getServedModelsForRun = jest.fn().mockResolvedValue({ items: ROWS, nextCursor: null });
  const tokenSvc = { getServedModelsForRun } as unknown as TokenSvcClientService;

  const service = new ServedModelService(runsRepo, tierOrgConfig, tokenSvc);
  return { service, findOne, getForOrg, getServedModelsForRun };
}

describe('ServedModelService.getForRun', () => {
  it('throws NotFoundException for a flowRunId not owned by the org, without checking disclosure or calling token-svc', async () => {
    const { service, getForOrg, getServedModelsForRun } = makeService({ runFound: false });

    await expect(service.getForRun(ORG_ID, RUN_ID)).rejects.toBeInstanceOf(NotFoundException);
    expect(getForOrg).not.toHaveBeenCalled();
    expect(getServedModelsForRun).not.toHaveBeenCalled();
  });

  it('scopes the ownership lookup by both flowRunId and organizationId', async () => {
    const { service, findOne } = makeService();
    await service.getForRun(ORG_ID, RUN_ID);
    expect(findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { flowRunId: RUN_ID, organizationId: ORG_ID } }));
  });

  it('returns [] (opaque) when the org disclosure setting is OFF, without calling token-svc', async () => {
    const { service, getServedModelsForRun } = makeService({ modelDisclosure: false });

    const result = await service.getForRun(ORG_ID, RUN_ID);

    expect(result).toEqual([]);
    expect(getServedModelsForRun).not.toHaveBeenCalled();
  });

  it('calls token-svc and returns the served-model rows when disclosure is ON', async () => {
    const { service, getServedModelsForRun } = makeService({ modelDisclosure: true });

    const result = await service.getForRun(ORG_ID, RUN_ID);

    expect(result).toEqual(ROWS);
    expect(getServedModelsForRun).toHaveBeenCalledWith(ORG_ID, RUN_ID);
  });

  it('passes through multiple rows for the same vertexId unchanged (circuit-breaker shed observability)', async () => {
    const { service } = makeService({ modelDisclosure: true });
    const result = await service.getForRun(ORG_ID, RUN_ID);
    const forV1 = result.filter((r) => r.vertexId === 'v1');
    expect(forV1).toHaveLength(2);
  });
});
