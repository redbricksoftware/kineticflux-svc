import { Test } from '@nestjs/testing';
import { DataSource, Repository } from 'typeorm';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  Flow,
  FlowRun,
  FlowVersion,
  RunPriorityTierENUM,
  RunTriggerENUM,
} from '@kineticflux/shared-dto';
import { TemplateTestRunService } from './templateTestRun.service';
import { RunsEnqueueService } from '../../runs/services/runsEnqueue.service';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { TEMPLATE_TEST_RUN_STARTED } from '../events/template.events';

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const ORG_ID = 'org-0000-0000-0000-000000000001';
const USER_ID = 'user-0000-0000-0000-000000000001';
const TEMPLATE_ID = 'tpl-0000-0000-0000-000000000001';
const FAKE_RUN_ID = 'run-fake-0000-0000-0000000000001';
const FAKE_FLOW_ID = 'flow-ephemeral-000000000000001';
const FAKE_VERSION_ID = 'fv-ephemeral-0000000000000001';

const platformAdminCaller = {
  userId: USER_ID,
};

function makeFakeRun(flowId: string): Partial<FlowRun> {
  return {
    flowRunId: FAKE_RUN_ID,
    flowId,
    organizationId: ORG_ID,
  } as FlowRun;
}

const FAKE_QUEUE_DESCRIPTOR = {
  flowRunId: FAKE_RUN_ID,
  tier: RunPriorityTierENUM.DEFAULT,
};

// ─── Fake EntityManager ────────────────────────────────────────────────────────

function makeFakeEm(opts: {
  savedFlow?: Partial<Flow>;
  savedVersion?: Partial<FlowVersion>;
  savedRun?: Partial<FlowRun>;
  kickoffResult?: { run: Partial<FlowRun>; queueDescriptor: typeof FAKE_QUEUE_DESCRIPTOR };
  throwOnKickoff?: Error;
  throwOnFlowSave?: Error;
}) {
  const savedEntities: unknown[] = [];
  let callCount = 0;

  return {
    create: jest.fn().mockImplementation((_cls: unknown, data: unknown) => ({ ...(data as object) })),
    save: jest.fn().mockImplementation(async (_cls: unknown, entity: unknown) => {
      callCount++;
      if (opts.throwOnFlowSave && callCount === 1) {
        throw opts.throwOnFlowSave;
      }
      const saved = { ...(entity as object) };
      savedEntities.push(saved);
      return saved;
    }),
    query: jest.fn().mockResolvedValue([{ next: 1 }]),
    findOne: jest.fn().mockResolvedValue(null),
    delete: jest.fn().mockResolvedValue({ affected: 1, raw: {} }),
    _savedEntities: savedEntities,
  };
}

// ─── Suite ────────────────────────────────────────────────────────────────────

describe('TemplateTestRunService', () => {
  let service: TemplateTestRunService;
  let dataSource: { transaction: jest.Mock; getRepository: jest.Mock };
  let runsEnqueueService: jest.Mocked<Pick<RunsEnqueueService, 'kickoffWithinTransaction' | 'enqueueRun'>>;
  let events: jest.Mocked<KFEventEmitterV2>;
  let flowRead: jest.Mocked<Repository<Flow>>;

  beforeEach(async () => {
    runsEnqueueService = {
      kickoffWithinTransaction: jest.fn().mockResolvedValue({
        run: makeFakeRun(FAKE_FLOW_ID),
        queueDescriptor: FAKE_QUEUE_DESCRIPTOR,
      }),
      enqueueRun: jest.fn().mockResolvedValue(undefined),
    };

    events = {
      sendMessage: jest.fn().mockResolvedValue(undefined),
    } as jest.Mocked<KFEventEmitterV2>;

    flowRead = {
      findOne: jest.fn().mockResolvedValue(null),
    } as unknown as jest.Mocked<Repository<Flow>>;

    // Default transaction mock: runs callback with a fake EntityManager whose
    // save returns the entity with injected IDs.
    dataSource = {
      transaction: jest.fn().mockImplementation(async (cb: (em: unknown) => Promise<unknown>) => {
        const fakeEm = {
          create: jest.fn().mockImplementation((_cls: unknown, data: unknown) => ({ ...(data as object) })),
          save: jest.fn().mockImplementation(async (_cls: unknown, entity: unknown) => ({
            ...(entity as object),
            flowId: FAKE_FLOW_ID,
            flowVersionId: FAKE_VERSION_ID,
          })),
          query: jest.fn().mockResolvedValue([{ next: 1 }]),
        };
        return cb(fakeEm);
      }),
      getRepository: jest.fn().mockImplementation((_cls: unknown) => flowRead),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        TemplateTestRunService,
        { provide: DataSource, useValue: dataSource },
        { provide: RunsEnqueueService, useValue: runsEnqueueService },
        { provide: KFEventEmitterV2, useValue: events },
        { provide: getRepositoryToken(Flow, 'read'), useValue: flowRead },
      ],
    }).compile();

    service = moduleRef.get(TemplateTestRunService);
  });

  // ─── kickoff() happy path ──────────────────────────────────────────────────

  describe('kickoff()', () => {
    it('returns runId and ephemeralFlowId', async () => {
      const result = await service.kickoff(
        ORG_ID,
        TEMPLATE_ID,
        { nodes: [], edges: [] },
        platformAdminCaller,
      );

      expect(result).toMatchObject({
        runId: FAKE_RUN_ID,
        ephemeralFlowId: expect.any(String),
      });
    });

    it('runs everything inside a single transaction', async () => {
      await service.kickoff(ORG_ID, TEMPLATE_ID, { nodes: [], edges: [] }, platformAdminCaller);

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
    });

    it('calls kickoffWithinTransaction with required fields', async () => {
      await service.kickoff(ORG_ID, TEMPLATE_ID, { nodes: [], edges: [] }, platformAdminCaller);

      expect(runsEnqueueService.kickoffWithinTransaction).toHaveBeenCalledWith(
        expect.anything(), // em
        expect.objectContaining({
          organizationId: ORG_ID,
          triggeredBy: RunTriggerENUM.MANUAL_UI,
          flowSnapshot: expect.any(Object),
        }),
      );
    });

    it('calls enqueueRun post-commit with the descriptor', async () => {
      await service.kickoff(ORG_ID, TEMPLATE_ID, { nodes: [], edges: [] }, platformAdminCaller);

      expect(runsEnqueueService.enqueueRun).toHaveBeenCalledWith(
        expect.objectContaining({ flowRunId: FAKE_RUN_ID }),
      );
    });

    it('emits TEMPLATE_TEST_RUN_STARTED with correct payload', async () => {
      const result = await service.kickoff(
        ORG_ID,
        TEMPLATE_ID,
        { nodes: [], edges: [] },
        platformAdminCaller,
      );

      expect(events.sendMessage).toHaveBeenCalledWith(
        TEMPLATE_TEST_RUN_STARTED,
        expect.objectContaining({
          templateId: TEMPLATE_ID,
          runId: FAKE_RUN_ID,
          ephemeralFlowId: result.ephemeralFlowId,
          organizationId: ORG_ID,
          actorUserId: USER_ID,
        }),
      );
    });

    it('rolls back and does NOT enqueue when kickoffWithinTransaction rejects', async () => {
      runsEnqueueService.kickoffWithinTransaction.mockRejectedValueOnce(
        new Error('queue unavailable'),
      );

      // Override transaction mock to actually throw when kickoff fails
      dataSource.transaction.mockImplementationOnce(async (cb: (em: unknown) => Promise<unknown>) => {
        const fakeEm = {
          create: jest.fn().mockImplementation((_cls: unknown, data: unknown) => ({ ...(data as object) })),
          save: jest.fn().mockImplementation(async (_cls: unknown, entity: unknown) => ({
            ...(entity as object),
            flowId: FAKE_FLOW_ID,
            flowVersionId: FAKE_VERSION_ID,
          })),
          query: jest.fn().mockResolvedValue([{ next: 1 }]),
        };
        // kickoffWithinTransaction will throw inside the transaction callback
        return cb(fakeEm);
      });

      await expect(
        service.kickoff(ORG_ID, TEMPLATE_ID, { nodes: [], edges: [] }, platformAdminCaller),
      ).rejects.toThrow('queue unavailable');

      expect(runsEnqueueService.enqueueRun).not.toHaveBeenCalled();
    });

    it('does NOT emit event when kickoffWithinTransaction rejects', async () => {
      runsEnqueueService.kickoffWithinTransaction.mockRejectedValueOnce(
        new Error('queue unavailable'),
      );
      dataSource.transaction.mockImplementationOnce(async (cb: (em: unknown) => Promise<unknown>) => {
        const fakeEm = {
          create: jest.fn().mockImplementation((_cls: unknown, data: unknown) => ({ ...(data as object) })),
          save: jest.fn().mockImplementation(async (_cls: unknown, entity: unknown) => ({
            ...(entity as object),
            flowId: FAKE_FLOW_ID,
            flowVersionId: FAKE_VERSION_ID,
          })),
          query: jest.fn().mockResolvedValue([{ next: 1 }]),
        };
        return cb(fakeEm);
      });

      await expect(
        service.kickoff(ORG_ID, TEMPLATE_ID, { nodes: [], edges: [] }, platformAdminCaller),
      ).rejects.toThrow();

      expect(events.sendMessage).not.toHaveBeenCalled();
    });
  });

  // ─── onRunTerminal() ───────────────────────────────────────────────────────

  describe('onRunTerminal()', () => {
    it('deletes ephemeral Flow/FlowVersion/FlowRun when flow is ephemeral', async () => {
      const ephemeralFlow: Partial<Flow> = {
        flowId: FAKE_FLOW_ID,
        organizationId: ORG_ID,
        isEphemeralTestRun: true,
      };
      flowRead.findOne.mockResolvedValueOnce(ephemeralFlow as Flow);

      let deletedFlowId: string | undefined;
      let deletedFromFlowRun = false;
      let deletedFromFlowVersion = false;
      let deletedFromFlow = false;

      dataSource.transaction.mockImplementationOnce(async (cb: (em: unknown) => Promise<unknown>) => {
        const fakeEm = {
          findOne: jest.fn().mockResolvedValue({ ...ephemeralFlow }),
          delete: jest.fn().mockImplementation(async (_cls: unknown, criteria: unknown) => {
            const entity = _cls as { name?: string } | { name: string };
            const name = (entity as unknown as { name: string }).name ?? String(entity);
            if (name === 'FlowRun') deletedFromFlowRun = true;
            if (name === 'FlowVersion') deletedFromFlowVersion = true;
            if (name === 'Flow') {
              deletedFromFlow = true;
              deletedFlowId = (criteria as { flowId: string }).flowId;
            }
            return { affected: 1, raw: {} };
          }),
        };
        return cb(fakeEm);
      });

      await service.onRunTerminal({ flowId: FAKE_FLOW_ID });

      expect(deletedFromFlowRun).toBe(true);
      expect(deletedFromFlowVersion).toBe(true);
      expect(deletedFromFlow).toBe(true);
      expect(deletedFlowId).toBe(FAKE_FLOW_ID);
    });

    it('is a no-op for non-ephemeral flows', async () => {
      const realFlow: Partial<Flow> = {
        flowId: FAKE_FLOW_ID,
        organizationId: ORG_ID,
        isEphemeralTestRun: false,
      };
      flowRead.findOne.mockResolvedValueOnce(realFlow as Flow);

      await service.onRunTerminal({ flowId: FAKE_FLOW_ID });

      // transaction may be called for the inner findOne guard,
      // but no deletes should happen
      // The simplest check: if transaction was called, it should be with a no-op path
      // More precisely: since flowRead.findOne returns non-ephemeral, we return early before transaction
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('is a no-op when flow is not found', async () => {
      flowRead.findOne.mockResolvedValueOnce(null);

      await service.onRunTerminal({ flowId: 'no-such-flow' });

      expect(dataSource.transaction).not.toHaveBeenCalled();
    });
  });

  // ─── sweepOrphans() ───────────────────────────────────────────────────────

  describe('sweepOrphans()', () => {
    it('calls deleteEphemeralFlow for each orphaned ephemeral flow', async () => {
      const orphan1: Partial<Flow> = { flowId: 'orphan-1', isEphemeralTestRun: true };
      const orphan2: Partial<Flow> = { flowId: 'orphan-2', isEphemeralTestRun: true };

      // Mock dataSource.getRepository to return a repo that finds orphans
      const orphanRepo = {
        find: jest.fn().mockResolvedValue([orphan1, orphan2]),
      };
      dataSource.getRepository.mockReturnValue(orphanRepo);

      const deleteSpy = jest.spyOn(service, 'deleteEphemeralFlow').mockResolvedValue(undefined);

      await service.sweepOrphans();

      expect(deleteSpy).toHaveBeenCalledTimes(2);
      expect(deleteSpy).toHaveBeenCalledWith('orphan-1');
      expect(deleteSpy).toHaveBeenCalledWith('orphan-2');
    });

    it('is a no-op when there are no orphans', async () => {
      const orphanRepo = {
        find: jest.fn().mockResolvedValue([]),
      };
      dataSource.getRepository.mockReturnValue(orphanRepo);

      const deleteSpy = jest.spyOn(service, 'deleteEphemeralFlow').mockResolvedValue(undefined);

      await service.sweepOrphans();

      expect(deleteSpy).not.toHaveBeenCalled();
    });
  });
});
