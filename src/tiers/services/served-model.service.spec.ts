/**
 * Unit tests for ServedModelService — the Flux B Task 20 per-run served-model
 * disclosure read. Mirrors TierPublicViewService's spec strategy: construct
 * the service directly against jest.fn() collaborators rather than a full
 * Nest TestingModule.
 */
import { NotFoundException } from '@nestjs/common';
import type { Repository } from 'typeorm';
import type { FlowRun, FlowRunVertexResult } from '@kineticflux/shared-dto';
import type { ServedModelDTO } from '@kineticflux/shared-dto/tiers/servedModel.dto';
import { TierKeyENUM } from '@kineticflux/shared-dto/enums/tierKey.enum';
import { ServedModelService } from './served-model.service.js';
import type { TierOrgConfigService } from './tier-org-config.service.js';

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

  const getRawMany = jest.fn().mockResolvedValue(ROWS);
  const query: Record<string, jest.Mock> = { getRawMany };
  for (const step of ['select', 'addSelect', 'where', 'andWhere', 'groupBy', 'addGroupBy', 'orderBy']) query[step] = jest.fn(() => query);
  const results = { createQueryBuilder: () => query } as unknown as Repository<FlowRunVertexResult>;

  const service = new ServedModelService(runsRepo, tierOrgConfig, results);
  return { service, findOne, getForOrg, getRawMany, where: query.where };
}

describe('ServedModelService.getForRun', () => {
  it('throws NotFoundException for a flowRunId not owned by the org, without checking disclosure or reading the results', async () => {
    const { service, getForOrg, getRawMany } = makeService({ runFound: false });

    await expect(service.getForRun(ORG_ID, RUN_ID)).rejects.toBeInstanceOf(NotFoundException);
    expect(getForOrg).not.toHaveBeenCalled();
    expect(getRawMany).not.toHaveBeenCalled();
  });

  it('scopes the ownership lookup by both flowRunId and organizationId', async () => {
    const { service, findOne } = makeService();
    await service.getForRun(ORG_ID, RUN_ID);
    expect(findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { flowRunId: RUN_ID, organizationId: ORG_ID } }));
  });

  it('returns [] (opaque) when the org disclosure setting is OFF, without reading the results', async () => {
    const { service, getRawMany } = makeService({ modelDisclosure: false });

    const result = await service.getForRun(ORG_ID, RUN_ID);

    expect(result).toEqual([]);
    expect(getRawMany).not.toHaveBeenCalled();
  });

  it('returns the served-model rows when disclosure is ON', async () => {
    const { service, where } = makeService({ modelDisclosure: true });

    const result = await service.getForRun(ORG_ID, RUN_ID);

    expect(result).toEqual(ROWS);
    expect(where).toHaveBeenCalledWith(expect.stringContaining('r.organizationId = :orgId AND r.flowRunId = :flowRunId'), { orgId: ORG_ID, flowRunId: RUN_ID, tier: 'KF_TIER' });
  });
});
