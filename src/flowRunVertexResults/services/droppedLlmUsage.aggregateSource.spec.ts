import type { Repository } from 'typeorm';
import type { FlowRun } from '@kineticflux/shared-dto';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import type { UsageMetersService } from '../../token-svc/services/usageMeters.service.js';
import type { DroppedLlmUsageRecord } from '../entities/droppedLlmUsageRecord.entity.js';
import { DroppedUsageSourceENUM } from '../enums/droppedUsageSource.enum.js';
import { DroppedLlmUsageService } from './droppedLlmUsage.service.js';

function makeQb(raw: Array<Record<string, string>>) {
  const qb: Record<string, jest.Mock> = {};
  for (const m of ['leftJoin', 'select', 'addSelect', 'where', 'andWhere', 'groupBy', 'addGroupBy', 'orderBy']) qb[m] = jest.fn().mockReturnValue(qb);
  qb.getRawMany = jest.fn().mockResolvedValue(raw);
  return qb;
}

function makeSvc(raw: Array<Record<string, string>>) {
  const qb = makeQb(raw);
  const readRepo = { createQueryBuilder: jest.fn().mockReturnValue(qb) } as unknown as Repository<DroppedLlmUsageRecord>;
  const tokenSvc = { recordUsageAdmin: jest.fn() } as unknown as TokenSvcClientService;
  const svc = new DroppedLlmUsageService({} as unknown as Repository<DroppedLlmUsageRecord>, readRepo, {} as unknown as Repository<FlowRun>, { emit: jest.fn() } as unknown as KFEventEmitterV2, tokenSvc, {} as unknown as UsageMetersService);
  return { svc, qb };
}

describe('DroppedLlmUsageService.aggregate — source', () => {
  const raw = [
    {
      organizationId: 'org-1',
      flowId: 'flow-1',
      componentType: null as unknown as string,
      source: 'TOKEN_SVC_REJECT',
      droppedCount: '2',
      totalInputTokens: '10',
      totalOutputTokens: '5',
      firstOccurredAt: '2026-07-01T00:00:00.000Z',
      lastOccurredAt: '2026-07-02T00:00:00.000Z',
    },
  ];

  it('returns source on each aggregate row', async () => {
    const { svc } = makeSvc(raw);
    const rows = await svc.aggregate(new Date('2026-07-01'), new Date('2026-07-08'));
    expect(rows[0].source).toBe('TOKEN_SVC_REJECT');
    expect(rows[0].componentType).toBeNull();
  });

  it('applies a source filter when supplied', async () => {
    const { svc, qb } = makeSvc(raw);
    await svc.aggregate(new Date('2026-07-01'), new Date('2026-07-08'), undefined, DroppedUsageSourceENUM.TOKEN_SVC_REJECT);
    expect(qb.andWhere).toHaveBeenCalledWith('d.source = :source', { source: 'TOKEN_SVC_REJECT' });
  });
});
