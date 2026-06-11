import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import type { FindManyOptions, FindOptionsWhere } from 'typeorm';
import { Organization } from '@kineticflux/shared-dto';
import { DependencyGraphService } from '../services/dependencyGraph.service.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';
import { DependencyGraphReconcilerSchedule } from './dependencyGraphReconciler.schedule.js';

/** Build a leaderLock mock that wins the lock by default. */
function mockLeaderLock(wins = true): { acquire: jest.Mock; release: jest.Mock } {
  return {
    acquire: jest.fn().mockResolvedValue(wins),
    release: jest.fn().mockResolvedValue(undefined),
  };
}

describe('DependencyGraphReconcilerSchedule', () => {
  let schedule: DependencyGraphReconcilerSchedule;
  let graph: { reconcileOrg: jest.Mock };
  let orgRepo: { find: jest.Mock };
  let leaderLock: ReturnType<typeof mockLeaderLock>;

  beforeEach(async () => {
    graph = { reconcileOrg: jest.fn().mockResolvedValue({ flowsScanned: 0, edgesAdded: 0, edgesRemoved: 0, driftDetected: false }) };
    orgRepo = { find: jest.fn().mockResolvedValue([{ organizationId: 'org-1' }, { organizationId: 'org-2' }]) };
    leaderLock = mockLeaderLock(true);
    const m = await Test.createTestingModule({
      providers: [
        DependencyGraphReconcilerSchedule,
        { provide: DependencyGraphService, useValue: graph },
        { provide: getRepositoryToken(Organization, 'read'), useValue: orgRepo },
        { provide: RedisLeaderLockService, useValue: leaderLock },
      ],
    }).compile();
    schedule = m.get(DependencyGraphReconcilerSchedule);
  });

  it('runs sequentially across orgs (not in parallel)', async () => {
    await schedule.nightlyReconcile();
    expect(graph.reconcileOrg).toHaveBeenCalledTimes(2);
    expect(graph.reconcileOrg).toHaveBeenNthCalledWith(1, 'org-1');
    expect(graph.reconcileOrg).toHaveBeenNthCalledWith(2, 'org-2');
  });

  it('continues to next org when one fails', async () => {
    graph.reconcileOrg.mockReset();
    graph.reconcileOrg.mockRejectedValueOnce(new Error('boom for org-1')).mockResolvedValueOnce({ flowsScanned: 0, edgesAdded: 0, edgesRemoved: 0, driftDetected: false });
    await schedule.nightlyReconcile();
    expect(graph.reconcileOrg).toHaveBeenCalledTimes(2);
  });

  it('pages the org list cursor-style and passes the last id as the next cursor (ASMISC-4)', async () => {
    process.env['DEPGRAPH_RECONCILE_ORG_PAGE_SIZE'] = '2';
    // Re-create so the page-size env is read fresh.
    const local = { reconcileOrg: jest.fn().mockResolvedValue({ flowsScanned: 0, edgesAdded: 0, edgesRemoved: 0, driftDetected: false }) };
    const find = jest
      .fn<Promise<Partial<Organization>[]>, [FindManyOptions<Organization>]>()
      // page 1: full page of 2 → loop continues
      .mockResolvedValueOnce([{ organizationId: 'org-a' }, { organizationId: 'org-b' }])
      // page 2: partial page of 1 → loop stops after this page
      .mockResolvedValueOnce([{ organizationId: 'org-c' }]);
    const repo = { find };
    const lock = mockLeaderLock(true);
    const m = await Test.createTestingModule({
      providers: [
        DependencyGraphReconcilerSchedule,
        { provide: DependencyGraphService, useValue: local },
        { provide: getRepositoryToken(Organization, 'read'), useValue: repo },
        { provide: RedisLeaderLockService, useValue: lock },
      ],
    }).compile();
    const sched = m.get(DependencyGraphReconcilerSchedule);

    await sched.nightlyReconcile();

    expect(local.reconcileOrg).toHaveBeenCalledTimes(3);
    // Second page query must carry a MoreThan cursor seeded from the last id of page 1.
    const secondCallWhere = repo.find.mock.calls[1][0].where as FindOptionsWhere<Organization>;
    expect(secondCallWhere.organizationId).toBeDefined();
    delete process.env['DEPGRAPH_RECONCILE_ORG_PAGE_SIZE'];
  });

  // svc-17-F1: leader-lock regression suite
  describe('leader-lock (svc-17-F1)', () => {
    it('acquires the leader lock before touching any org', async () => {
      await schedule.nightlyReconcile();
      expect(leaderLock.acquire).toHaveBeenCalledWith('cron:depgraph-reconcile', expect.any(Number));
      // acquire must happen before the first reconcileOrg call
      const acquireOrder = leaderLock.acquire.mock.invocationCallOrder[0];
      const reconcileOrder = graph.reconcileOrg.mock.invocationCallOrder[0];
      expect(acquireOrder).toBeLessThan(reconcileOrder);
    });

    it('releases the leader lock in the finally block after a successful sweep', async () => {
      await schedule.nightlyReconcile();
      expect(leaderLock.release).toHaveBeenCalledWith('cron:depgraph-reconcile');
    });

    it('releases the leader lock even when reconcileOrg throws for every org', async () => {
      graph.reconcileOrg.mockRejectedValue(new Error('always fails'));
      await schedule.nightlyReconcile();
      expect(leaderLock.release).toHaveBeenCalledWith('cron:depgraph-reconcile');
    });

    it('skips the entire sweep when the lock is NOT acquired (another replica holds it)', async () => {
      leaderLock.acquire.mockResolvedValue(false);
      await schedule.nightlyReconcile();
      // No reconcileOrg calls — not the leader this tick
      expect(graph.reconcileOrg).not.toHaveBeenCalled();
      expect(orgRepo.find).not.toHaveBeenCalled();
    });

    it('skips the sweep when Redis is unavailable (acquire rejects)', async () => {
      leaderLock.acquire.mockRejectedValue(new Error('ECONNREFUSED redis'));
      await schedule.nightlyReconcile();
      expect(graph.reconcileOrg).not.toHaveBeenCalled();
    });

    it('does NOT call release when acquire returns false (never held)', async () => {
      leaderLock.acquire.mockResolvedValue(false);
      await schedule.nightlyReconcile();
      expect(leaderLock.release).not.toHaveBeenCalled();
    });
  });
});
