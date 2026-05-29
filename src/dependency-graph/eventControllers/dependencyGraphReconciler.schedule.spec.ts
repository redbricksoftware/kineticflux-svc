import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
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
      providers: [
        DependencyGraphReconcilerSchedule,
        { provide: DependencyGraphService, useValue: graph },
        { provide: getRepositoryToken(Organization, 'read'), useValue: orgRepo },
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
    graph.reconcileOrg
      .mockRejectedValueOnce(new Error('boom for org-1'))
      .mockResolvedValueOnce({ flowsScanned: 0, edgesAdded: 0, edgesRemoved: 0, driftDetected: false });
    await schedule.nightlyReconcile();
    expect(graph.reconcileOrg).toHaveBeenCalledTimes(2);
  });
});
