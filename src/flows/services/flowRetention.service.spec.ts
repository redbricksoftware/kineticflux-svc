import { Repository } from 'typeorm';
import { Flow } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { FlowRetentionService } from './flowRetention.service.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const FLOW_A = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const FLOW_B = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const FLOW_C = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';

// Dates relative to real runtime — tests are not time-sensitive on the scale of weeks.
const EXPIRED_DATE = new Date(Date.now() - 200 * 86_400_000); // 200 days ago — always past 90d retention
const WITHIN_DATE = new Date(Date.now() - 5 * 86_400_000); // 5 days ago — always within 90d retention

// N3: soft-delete is StandardFields.deletedDate (embedded), so the fixture sets
// standardFields.deletedDate rather than a bespoke deletedAt column.
function buildFlow(overrides: { flowId?: string; organizationId?: string; deletedDate?: Date | null }): Flow {
  return {
    flowId: overrides.flowId ?? FLOW_A,
    organizationId: overrides.organizationId ?? ORG,
    name: 'Test Flow',
    deletedByUserId: null,
    standardFields: { deletedDate: overrides.deletedDate ?? null },
  } as unknown as Flow;
}

function buildSut(readRows: Flow[]) {
  const qb = {
    // svc-19-F1: .comment() added to allow the @cross-org sentinel to chain.
    comment: jest.fn().mockReturnThis(),
    withDeleted: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue(readRows),
  };

  const flowRead: Partial<Repository<Flow>> = {
    createQueryBuilder: jest.fn().mockReturnValue(qb),
  };

  const flowWrite: Partial<Repository<Flow>> = {
    delete: jest.fn().mockResolvedValue({ affected: 1 }),
  };

  const events: Partial<KFEventEmitterV2> = {
    emit: jest.fn().mockReturnValue(true),
  };

  const leaderLock: Partial<RedisLeaderLockService> = {
    acquire: jest.fn().mockResolvedValue(true),
    release: jest.fn().mockResolvedValue(undefined),
  };

  const svc = new FlowRetentionService(flowWrite as Repository<Flow>, flowRead as Repository<Flow>, events as KFEventEmitterV2, leaderLock as RedisLeaderLockService);

  return { svc, flowRead, flowWrite, events, leaderLock };
}

describe('FlowRetentionService', () => {
  afterEach(() => {
    delete process.env['FLOW_SOFT_DELETE_RETENTION_DAYS'];
  });

  it('hard-deletes flows past the retention window', async () => {
    const expiredFlow = buildFlow({ flowId: FLOW_A, deletedDate: EXPIRED_DATE });
    const { svc, flowWrite, events } = buildSut([expiredFlow]);

    const result = await svc.hardDeleteExpired();

    expect(result.deleted).toBe(1);
    expect(flowWrite.delete).toHaveBeenCalledWith({ flowId: FLOW_A, organizationId: ORG, standardFields: { deletedDate: expect.objectContaining({ type: 'lessThan' }) as unknown } });
    expect(events.emit).toHaveBeenCalledWith('flow.hard_deleted', expect.objectContaining({ flowId: FLOW_A, organizationId: ORG }));
  });

  it('skips flows still within the retention window', async () => {
    const recentFlow = buildFlow({ flowId: FLOW_B, deletedDate: WITHIN_DATE });
    const { svc, flowWrite, events } = buildSut([recentFlow]);

    const result = await svc.hardDeleteExpired();

    expect(result.deleted).toBe(0);
    expect(flowWrite.delete).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('skips non-deleted flows (deletedAt IS NULL)', async () => {
    const activeFlow = buildFlow({ flowId: FLOW_C, deletedDate: null });
    const { svc, flowWrite, events } = buildSut([activeFlow]);

    const result = await svc.hardDeleteExpired();

    expect(result.deleted).toBe(0);
    expect(flowWrite.delete).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('respects FLOW_SOFT_DELETE_RETENTION_DAYS env override', async () => {
    process.env['FLOW_SOFT_DELETE_RETENTION_DAYS'] = '30';
    // WITHIN_DATE is 5 days ago — always within 30d retention window
    const recentDeletedFlow = buildFlow({ flowId: FLOW_B, deletedDate: WITHIN_DATE });
    const { svc, flowWrite } = buildSut([recentDeletedFlow]);

    const result = await svc.hardDeleteExpired();

    expect(result.deleted).toBe(0);
    expect(flowWrite.delete).not.toHaveBeenCalled();
  });

  it('says nothing of a flow that was restored in the meantime (svc-059-13)', async () => {
    const { svc, flowWrite, events } = buildSut([buildFlow({ flowId: FLOW_A, deletedDate: EXPIRED_DATE })]);
    (flowWrite.delete as jest.Mock).mockResolvedValue({ affected: 0 });
    expect(await svc.hardDeleteExpired()).toEqual({ deleted: 0 });
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('continues processing remaining flows when one delete fails', async () => {
    const expiredA = buildFlow({ flowId: FLOW_A, deletedDate: EXPIRED_DATE });
    const expiredB = buildFlow({ flowId: FLOW_B, organizationId: ORG, deletedDate: EXPIRED_DATE });
    const { svc, flowWrite, events } = buildSut([expiredA, expiredB]);

    (flowWrite.delete as jest.Mock).mockRejectedValueOnce(new Error('DB error')).mockResolvedValueOnce({ affected: 1 });

    const result = await svc.hardDeleteExpired();

    expect(result.deleted).toBe(1);
    expect(events.emit).toHaveBeenCalledTimes(1);
    expect(events.emit).toHaveBeenCalledWith('flow.hard_deleted', expect.objectContaining({ flowId: FLOW_B }));
  });

  it('runRetentionCron skips the sweep when the leader lock is not acquired', async () => {
    const { svc, flowRead, leaderLock } = buildSut([]);
    (leaderLock.acquire as jest.Mock).mockResolvedValue(false);

    await svc.runRetentionCron();

    expect(flowRead.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('runRetentionCron releases the leader lock after a successful sweep', async () => {
    const expiredFlow = buildFlow({ flowId: FLOW_A, deletedDate: EXPIRED_DATE });
    const { svc, leaderLock } = buildSut([expiredFlow]);

    await svc.runRetentionCron();

    expect(leaderLock.release).toHaveBeenCalledWith('cron:flow-retention');
  });
});
