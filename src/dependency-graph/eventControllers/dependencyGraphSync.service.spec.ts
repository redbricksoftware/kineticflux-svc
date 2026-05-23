import { Test } from '@nestjs/testing';
import { DependencyGraphService } from '../services/dependencyGraph.service';
import { DependencyGraphSyncService } from './dependencyGraphSync.service';

describe('DependencyGraphSyncService', () => {
  let sync: DependencyGraphSyncService;
  let graph: { extractEdgesForFlow: jest.Mock };

  beforeEach(async () => {
    graph = { extractEdgesForFlow: jest.fn().mockResolvedValue(undefined) };
    const moduleRef = await Test.createTestingModule({
      providers: [DependencyGraphSyncService, { provide: DependencyGraphService, useValue: graph }],
    }).compile();
    sync = moduleRef.get(DependencyGraphSyncService);
  });

  it('re-extracts on flow.published', async () => {
    await sync.onFlowPublished({ flowId: 'f1', organizationId: 'o1', flowVersionId: 'v1', actorUserId: 'u1' });
    expect(graph.extractEdgesForFlow).toHaveBeenCalledWith('f1', 'o1');
  });

  it('re-extracts on flow.draft.updated only when there is no published version (the published edges are authoritative otherwise)', async () => {
    await sync.onFlowDraftUpdated({ flowId: 'f1', organizationId: 'o1', draftVersionId: 'v2', hasPublishedVersion: false });
    expect(graph.extractEdgesForFlow).toHaveBeenCalledTimes(1);
    graph.extractEdgesForFlow.mockClear();
    await sync.onFlowDraftUpdated({ flowId: 'f1', organizationId: 'o1', draftVersionId: 'v2', hasPublishedVersion: true });
    expect(graph.extractEdgesForFlow).not.toHaveBeenCalled();
  });

  it('re-extracts on flow_secret_binding.created and .deleted', async () => {
    await sync.onBindingCreated({ flowId: 'f1', organizationId: 'o1' });
    await sync.onBindingDeleted({ flowId: 'f1', organizationId: 'o1' });
    expect(graph.extractEdgesForFlow).toHaveBeenCalledTimes(2);
  });
});
