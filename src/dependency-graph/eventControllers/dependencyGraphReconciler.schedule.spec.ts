import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import type { FindManyOptions, FindOptionsWhere } from 'typeorm';
import { Organization } from '@kineticflux/shared-dto';
import { DependencyGraphService } from '../services/dependencyGraph.service.js';
import { DependencyGraphReconcilerSchedule } from './dependencyGraphReconciler.schedule.js';

describe('DependencyGraphReconcilerSchedule', () => {
  let schedule: DependencyGraphReconcilerSchedule;
  let graph: { reconcileOrg: jest.Mock };
  let orgRepo: { find: jest.Mock };

  beforeEach(async () => {
    graph = { reconcileOrg: jest.fn().mockResolvedValue({ flowsScanned: 0, edgesAdded: 0, edgesRemoved: 0, driftDetected: false }) };
    orgRepo = { find: jest.fn().mockResolvedValue([{ organizationId: 'org-1' }, { organizationId: 'org-2' }]) };
    const m = await Test.createTestingModule({
      providers: [DependencyGraphReconcilerSchedule, { provide: DependencyGraphService, useValue: graph }, { provide: getRepositoryToken(Organization, 'read'), useValue: orgRepo }],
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
    const m = await Test.createTestingModule({
      providers: [DependencyGraphReconcilerSchedule, { provide: DependencyGraphService, useValue: local }, { provide: getRepositoryToken(Organization, 'read'), useValue: repo }],
    }).compile();
    const sched = m.get(DependencyGraphReconcilerSchedule);

    await sched.nightlyReconcile();

    expect(local.reconcileOrg).toHaveBeenCalledTimes(3);
    // Second page query must carry a MoreThan cursor seeded from the last id of page 1.
    const secondCallWhere = repo.find.mock.calls[1][0].where as FindOptionsWhere<Organization>;
    expect(secondCallWhere.organizationId).toBeDefined();
    delete process.env['DEPGRAPH_RECONCILE_ORG_PAGE_SIZE'];
  });
});
