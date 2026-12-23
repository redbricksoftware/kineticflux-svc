import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { NodeTypeENUM } from '@kineticflux/shared-dto';
import { DependencyGraphService } from '../services/dependencyGraph.service.js';
import { DependencyGraphSyncService } from './dependencyGraphSync.service.js';

describe('DependencyGraphSyncService', () => {
  let sync: DependencyGraphSyncService;
  let graph: { extractEdgesForFlow: jest.Mock; purgeBySource: jest.Mock; purgeByTarget: jest.Mock };

  beforeEach(async () => {
    graph = {
      extractEdgesForFlow: jest.fn().mockResolvedValue(undefined),
      purgeBySource: jest.fn().mockResolvedValue(undefined),
      purgeByTarget: jest.fn().mockResolvedValue(undefined),
    };
    const moduleRef = await Test.createTestingModule({
      providers: [DependencyGraphSyncService, { provide: DependencyGraphService, useValue: graph }],
    }).compile();
    sync = moduleRef.get(DependencyGraphSyncService);
  });

  it('re-extracts on flow.published', async () => {
    await sync.onFlowPublished({ flowId: 'f1', organizationId: 'o1', flowVersionId: 'v1', actorUserId: 'u1' });
    expect(graph.extractEdgesForFlow).toHaveBeenCalledWith('f1', 'o1');
  });

  it('re-extracts on flow.reverted, which changes the published version (svc-049-04)', async () => {
    const events = new EventEmitter2();
    const app = await Test.createTestingModule({ imports: [EventEmitterModule.forRoot()], providers: [DependencyGraphSyncService, { provide: DependencyGraphService, useValue: graph }] })
      .overrideProvider(EventEmitter2)
      .useValue(events)
      .compile();
    await app.init();
    events.emit('flow.reverted', { flowId: 'f1', organizationId: 'o1' });
    expect(graph.extractEdgesForFlow).toHaveBeenCalledWith('f1', 'o1');
    await app.close();
  });

  it('re-extracts on flow.draft.updated only when there is no published version (the published edges are authoritative otherwise)', async () => {
    await sync.onFlowDraftUpdated({ flowId: 'f1', organizationId: 'o1', flowVersionId: 'v2', hasPublishedVersion: false });
    expect(graph.extractEdgesForFlow).toHaveBeenCalledTimes(1);
    graph.extractEdgesForFlow.mockClear();
    await sync.onFlowDraftUpdated({ flowId: 'f1', organizationId: 'o1', flowVersionId: 'v2', hasPublishedVersion: true });
    expect(graph.extractEdgesForFlow).not.toHaveBeenCalled();
  });

  it('re-extracts on flow_secret_binding.created and .deleted', async () => {
    await sync.onBindingCreated({ flowId: 'f1', organizationId: 'o1' });
    await sync.onBindingDeleted({ flowId: 'f1', organizationId: 'o1' });
    expect(graph.extractEdgesForFlow).toHaveBeenCalledTimes(2);
  });

  // ---------------------------------------------------------------------------
  // SVC-PERF-009 — coalesce concurrent per-binding re-extractions
  // ---------------------------------------------------------------------------

  describe('coalesced re-extraction (SVC-PERF-009)', () => {
    /** A controllable extractEdgesForFlow: resolves only when `release()` is called. */
    function makeDeferredExtraction() {
      let release!: () => void;
      const promise = new Promise<{ edgesAdded: number; edgesRemoved: number }>((resolve) => {
        release = () => resolve({ edgesAdded: 0, edgesRemoved: 0 });
      });
      return { promise, release };
    }

    it('coalesces N concurrent events for the SAME flow into exactly ONE extractEdgesForFlow call', async () => {
      const { promise, release } = makeDeferredExtraction();
      graph.extractEdgesForFlow.mockReturnValueOnce(promise);

      // Three "rows changed" events fire before the first extraction resolves —
      // mirrors rebuildBindings emitting K per-row events in the same tick.
      const p1 = sync.onBindingCreated({ flowId: 'f1', organizationId: 'o1' });
      const p2 = sync.onBindingCreated({ flowId: 'f1', organizationId: 'o1' });
      const p3 = sync.onBindingDeleted({ flowId: 'f1', organizationId: 'o1' });

      expect(graph.extractEdgesForFlow).toHaveBeenCalledTimes(1);

      release();
      await Promise.all([p1, p2, p3]);

      // A trailing re-run fires because p2/p3 arrived while the first call was
      // in flight — but NOT one call per event (2 total, not 3).
      expect(graph.extractEdgesForFlow).toHaveBeenCalledTimes(2);
    });

    it('does NOT coalesce events for DIFFERENT flows — each flow gets its own extraction', async () => {
      const d1 = makeDeferredExtraction();
      const d2 = makeDeferredExtraction();
      graph.extractEdgesForFlow.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise);

      const p1 = sync.onBindingCreated({ flowId: 'f1', organizationId: 'o1' });
      const p2 = sync.onBindingCreated({ flowId: 'f2', organizationId: 'o1' });

      expect(graph.extractEdgesForFlow).toHaveBeenCalledTimes(2);
      expect(graph.extractEdgesForFlow).toHaveBeenCalledWith('f1', 'o1');
      expect(graph.extractEdgesForFlow).toHaveBeenCalledWith('f2', 'o1');

      d1.release();
      d2.release();
      await Promise.all([p1, p2]);
    });

    it('does NOT coalesce events for the same flowId in DIFFERENT orgs', async () => {
      const d1 = makeDeferredExtraction();
      const d2 = makeDeferredExtraction();
      graph.extractEdgesForFlow.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise);

      const p1 = sync.onBindingCreated({ flowId: 'f1', organizationId: 'org-a' });
      const p2 = sync.onBindingCreated({ flowId: 'f1', organizationId: 'org-b' });

      expect(graph.extractEdgesForFlow).toHaveBeenCalledTimes(2);

      d1.release();
      d2.release();
      await Promise.all([p1, p2]);
    });

    it('sequential (non-overlapping) events for the same flow each get their own extraction', async () => {
      await sync.onBindingCreated({ flowId: 'f1', organizationId: 'o1' });
      await sync.onBindingCreated({ flowId: 'f1', organizationId: 'o1' });
      expect(graph.extractEdgesForFlow).toHaveBeenCalledTimes(2);
    });

    it('a trailing re-run failure is logged and does not throw out of the original event handler', async () => {
      const { promise, release } = makeDeferredExtraction();
      graph.extractEdgesForFlow.mockReturnValueOnce(promise).mockRejectedValueOnce(new Error('boom'));

      const p1 = sync.onBindingCreated({ flowId: 'f1', organizationId: 'o1' });
      const p2 = sync.onBindingCreated({ flowId: 'f1', organizationId: 'o1' }); // triggers the trailing re-run

      release();
      await expect(p1).resolves.toBeUndefined();
      await expect(p2).resolves.toBeUndefined();

      // Give the fire-and-forget trailing re-run's rejection a tick to settle.
      await new Promise((r) => setImmediate(r));
      expect(graph.extractEdgesForFlow).toHaveBeenCalledTimes(2);
    });
  });

  // flow.deleted purges the edges, and a restored flow stayed without them until the next save.
  it('re-extracts on flow.restored (svc-081-02)', async () => {
    expect(Reflect.getMetadata('EVENT_LISTENER_METADATA', sync.onFlowRestored)).toEqual([expect.objectContaining({ event: 'flow.restored' })]);
    await sync.onFlowRestored({ flowId: 'f1', organizationId: 'o1' });
    expect(graph.extractEdgesForFlow).toHaveBeenCalledWith('f1', 'o1');
  });

  it('purges both sides on flow.deleted', async () => {
    await sync.onFlowDeleted({ flowId: 'f1', organizationId: 'o1' });
    expect(graph.purgeBySource).toHaveBeenCalledWith({ organizationId: 'o1', sourceId: 'f1' });
    expect(graph.purgeByTarget).toHaveBeenCalledWith({ organizationId: 'o1', targetId: 'f1' });
  });

  it('purges by CONNECTOR_INSTANCE target on connector_instance.deleted', async () => {
    await sync.onConnectorInstanceDeleted({ connectorInstanceId: 'ci-1', organizationId: 'o1' });
    expect(graph.purgeByTarget).toHaveBeenCalledWith({ organizationId: 'o1', targetId: 'ci-1', targetType: NodeTypeENUM.CONNECTOR_INSTANCE });
  });

  it('purges by SECRET_REF target on secretref.deleted', async () => {
    await sync.onSecretRefDeleted({ secretRefId: 'sr-1', organizationId: 'o1' });
    expect(graph.purgeByTarget).toHaveBeenCalledWith({ organizationId: 'o1', targetId: 'sr-1', targetType: NodeTypeENUM.SECRET_REF });
  });
});
