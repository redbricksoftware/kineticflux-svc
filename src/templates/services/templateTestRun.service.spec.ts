import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Flow, FlowRun, FlowVersion, RunPriorityTierENUM, RunTriggerENUM, Template } from '@kineticflux/shared-dto';
import { TemplateTestRunService } from './templateTestRun.service.js';
import { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import { BudgetGate } from '../../budget/services/budgetGate.service.js';
import { BudgetGateUnavailableException } from '../../budget/exceptions/budgetGateUnavailable.exception.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TEMPLATE_TEST_RUN_STARTED } from '../events/template.events.js';

// Chainable QueryBuilder mock — covers all methods the service touches across
// select and delete paths. `getOne`/`getMany` resolve to the supplied result;
// `execute` returns a stub QueryResult.
function makeQbMock<T>(result: T | T[] | null) {
  const qb = {
    comment: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    delete: jest.fn().mockReturnThis(),
    from: jest.fn().mockReturnThis(),
    getOne: jest.fn().mockResolvedValue(Array.isArray(result) ? (result[0] ?? null) : result),
    getMany: jest.fn().mockResolvedValue(Array.isArray(result) ? result : result ? [result] : []),
    execute: jest.fn().mockResolvedValue({ affected: 1, raw: {} }),
  };
  return qb;
}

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
  };
}

const FAKE_QUEUE_DESCRIPTOR = {
  flowRunId: FAKE_RUN_ID,
  tier: RunPriorityTierENUM.DEFAULT,
};

// ─── Suite ────────────────────────────────────────────────────────────────────

describe('TemplateTestRunService', () => {
  let service: TemplateTestRunService;
  let dataSource: { transaction: jest.Mock; getRepository: jest.Mock };
  let runsEnqueueService: jest.Mocked<Pick<RunsEnqueueService, 'kickoffWithinTransaction' | 'enqueueRun'>>;
  let events: { sendMessage: jest.Mock };
  let flowRead: { createQueryBuilder: jest.Mock };
  let budgetGate: { assertCreditsAvailable: jest.Mock };
  let templateRead: { findOne: jest.Mock };

  beforeEach(async () => {
    budgetGate = { assertCreditsAvailable: jest.fn().mockResolvedValue(undefined) };
    templateRead = { findOne: jest.fn().mockResolvedValue({ templateId: TEMPLATE_ID }) };

    runsEnqueueService = {
      kickoffWithinTransaction: jest.fn().mockResolvedValue({
        run: makeFakeRun(FAKE_FLOW_ID),
        queueDescriptor: FAKE_QUEUE_DESCRIPTOR,
      }),
      enqueueRun: jest.fn().mockResolvedValue(undefined),
    };

    events = {
      sendMessage: jest.fn().mockResolvedValue(undefined),
    };

    flowRead = {
      createQueryBuilder: jest.fn().mockReturnValue(makeQbMock(null)),
    };

    // Default transaction mock: runs callback with a fake EntityManager whose
    // save returns the entity with injected IDs.
    dataSource = {
      transaction: jest.fn().mockImplementation(async (cb: (em: unknown) => Promise<unknown>) => {
        const fakeEm = {
          create: jest.fn().mockImplementation((_cls: unknown, data: unknown) => ({ ...(data as object) })),
          save: jest.fn().mockImplementation((_cls: unknown, entity: unknown) =>
            Promise.resolve({
              ...(entity as object),
              flowId: FAKE_FLOW_ID,
              flowVersionId: FAKE_VERSION_ID,
            }),
          ),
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
        { provide: BudgetGate, useValue: budgetGate },
        { provide: KFEventEmitterV2, useValue: events },
        { provide: getRepositoryToken(Flow, 'read'), useValue: flowRead },
        { provide: getRepositoryToken(Template, 'read'), useValue: templateRead },
      ],
    }).compile();

    service = moduleRef.get(TemplateTestRunService);
  });

  // ─── kickoff() happy path ──────────────────────────────────────────────────

  describe('kickoff()', () => {
    it('returns runId and ephemeralFlowId', async () => {
      const result = await service.kickoff(ORG_ID, TEMPLATE_ID, { nodes: [], edges: [] }, platformAdminCaller);

      expect(result).toMatchObject({
        runId: FAKE_RUN_ID,
        ephemeralFlowId: expect.any(String) as string,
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
          triggeredBy: RunTriggerENUM.TEMPLATE_TEST,
          flowSnapshot: expect.any(Object) as object,
        }),
      );
    });

    it('calls enqueueRun post-commit with the descriptor', async () => {
      await service.kickoff(ORG_ID, TEMPLATE_ID, { nodes: [], edges: [] }, platformAdminCaller);

      expect(runsEnqueueService.enqueueRun).toHaveBeenCalledWith(expect.objectContaining({ flowRunId: FAKE_RUN_ID }));
    });

    it('emits TEMPLATE_TEST_RUN_STARTED with correct payload', async () => {
      const result = await service.kickoff(ORG_ID, TEMPLATE_ID, { nodes: [], edges: [] }, platformAdminCaller);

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
      runsEnqueueService.kickoffWithinTransaction.mockRejectedValueOnce(new Error('queue unavailable'));

      // Override transaction mock to actually throw when kickoff fails
      dataSource.transaction.mockImplementationOnce(async (cb: (em: unknown) => Promise<unknown>) => {
        const fakeEm = {
          create: jest.fn().mockImplementation((_cls: unknown, data: unknown) => ({ ...(data as object) })),
          save: jest.fn().mockImplementation((_cls: unknown, entity: unknown) =>
            Promise.resolve({
              ...(entity as object),
              flowId: FAKE_FLOW_ID,
              flowVersionId: FAKE_VERSION_ID,
            }),
          ),
          query: jest.fn().mockResolvedValue([{ next: 1 }]),
        };
        // kickoffWithinTransaction will throw inside the transaction callback
        return cb(fakeEm);
      });

      await expect(service.kickoff(ORG_ID, TEMPLATE_ID, { nodes: [], edges: [] }, platformAdminCaller)).rejects.toThrow('queue unavailable');

      expect(runsEnqueueService.enqueueRun).not.toHaveBeenCalled();
    });

    it('does NOT emit event when kickoffWithinTransaction rejects', async () => {
      runsEnqueueService.kickoffWithinTransaction.mockRejectedValueOnce(new Error('queue unavailable'));
      dataSource.transaction.mockImplementationOnce(async (cb: (em: unknown) => Promise<unknown>) => {
        const fakeEm = {
          create: jest.fn().mockImplementation((_cls: unknown, data: unknown) => ({ ...(data as object) })),
          save: jest.fn().mockImplementation((_cls: unknown, entity: unknown) =>
            Promise.resolve({
              ...(entity as object),
              flowId: FAKE_FLOW_ID,
              flowVersionId: FAKE_VERSION_ID,
            }),
          ),
          query: jest.fn().mockResolvedValue([{ next: 1 }]),
        };
        return cb(fakeEm);
      });

      await expect(service.kickoff(ORG_ID, TEMPLATE_ID, { nodes: [], edges: [] }, platformAdminCaller)).rejects.toThrow();

      expect(events.sendMessage).not.toHaveBeenCalled();
    });
  });

  // ─── SVC-SEC-173 — the test run is gated on credits like every other run ───

  describe('kickoff() budget gate (SVC-SEC-173)', () => {
    it('runs the credit gate for the calling org', async () => {
      await service.kickoff(ORG_ID, TEMPLATE_ID, { nodes: [], edges: [] }, platformAdminCaller);

      expect(budgetGate.assertCreditsAvailable).toHaveBeenCalledWith(ORG_ID, 'deny');
    });

    /**
     * SVC-SEC-054 ruling #18. SVC-SEC-173 exists because a run could start here
     * with NO credit enforcement at all; leaving the gate fail-open would
     * re-open exactly that hole for the full duration of any token-svc outage.
     * ADMISSION → deny, and nothing is written.
     */
    it('refuses the test run when the credit check is unavailable, and writes no rows', async () => {
      budgetGate.assertCreditsAvailable.mockRejectedValueOnce(new BudgetGateUnavailableException('credit_check'));

      const thrown = await service.kickoff(ORG_ID, TEMPLATE_ID, { nodes: [], edges: [] }, platformAdminCaller).catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(BudgetGateUnavailableException);
      expect((thrown as BudgetGateUnavailableException).getStatus()).toBe(503);
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('gates BEFORE the transaction opens — no DB round-trip while waiting on token-svc', async () => {
      const order: string[] = [];
      budgetGate.assertCreditsAvailable.mockImplementation(() => {
        order.push('gate');
        return Promise.resolve();
      });
      dataSource.transaction.mockImplementationOnce(async (cb: (em: unknown) => Promise<unknown>) => {
        order.push('transaction');
        const fakeEm = {
          create: jest.fn().mockImplementation((_cls: unknown, data: unknown) => ({ ...(data as object) })),
          save: jest.fn().mockImplementation((_cls: unknown, entity: unknown) => Promise.resolve({ ...(entity as object), flowId: FAKE_FLOW_ID, flowVersionId: FAKE_VERSION_ID })),
          query: jest.fn().mockResolvedValue([{ next: 1 }]),
        };
        return cb(fakeEm);
      });

      await service.kickoff(ORG_ID, TEMPLATE_ID, { nodes: [], edges: [] }, platformAdminCaller);

      expect(order).toEqual(['gate', 'transaction']);
    });

    it('a SUSPENDED / credit-exhausted org gets NO ephemeral rows, NO run, NO enqueue and NO event', async () => {
      budgetGate.assertCreditsAvailable.mockRejectedValueOnce(new Error('BUDGET_EXCEEDED'));

      await expect(service.kickoff(ORG_ID, TEMPLATE_ID, { nodes: [], edges: [] }, platformAdminCaller)).rejects.toThrow('BUDGET_EXCEEDED');

      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(runsEnqueueService.kickoffWithinTransaction).not.toHaveBeenCalled();
      expect(runsEnqueueService.enqueueRun).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('gates AFTER the template-existence check, so a bogus templateId still 404s rather than leaking budget state', async () => {
      budgetGate.assertCreditsAvailable.mockRejectedValue(new Error('BUDGET_EXCEEDED'));
      templateRead.findOne.mockResolvedValueOnce(null);

      await expect(service.kickoff(ORG_ID, 'no-such-template', { nodes: [], edges: [] }, platformAdminCaller)).rejects.toThrow('Template not found');

      expect(budgetGate.assertCreditsAvailable).not.toHaveBeenCalled();
    });
  });

  // ─── onRunTerminal() ───────────────────────────────────────────────────────

  describe('onRunTerminal()', () => {
    it('deletes ephemeral Flow/FlowVersion/FlowRun when flow is ephemeral', async () => {
      // svc-34-F6: seed the in-memory set so onRunTerminal does not short-circuit.
      // In production kickoff() adds the id; tests call the handler directly.
      (service as unknown as { ephemeralFlowIds: Set<string> }).ephemeralFlowIds.add(FAKE_FLOW_ID);

      const ephemeralFlow: Partial<Flow> = {
        flowId: FAKE_FLOW_ID,
        organizationId: ORG_ID,
        isEphemeralTestRun: true,
      };
      const readQb = makeQbMock(ephemeralFlow);
      flowRead.createQueryBuilder.mockReturnValue(readQb);

      const lookupQb = makeQbMock(ephemeralFlow);
      const flowRunDeleteQb = makeQbMock(null);
      const flowDeleteQb = makeQbMock(null);
      const emDelete = jest.fn().mockResolvedValue({ affected: 1, raw: {} });

      dataSource.transaction.mockImplementationOnce(async (cb: (em: unknown) => Promise<unknown>) => {
        const fakeEm = {
          createQueryBuilder: jest.fn().mockReturnValueOnce(lookupQb).mockReturnValueOnce(flowRunDeleteQb).mockReturnValueOnce(flowDeleteQb),
          delete: emDelete,
        };
        return cb(fakeEm);
      });

      await service.onRunTerminal({ flowId: FAKE_FLOW_ID });

      // Cross-org marker on the read-replica lookup and the transactional flow lookup.
      expect(readQb.comment).toHaveBeenCalledWith(expect.stringContaining('@cross-org:'));
      expect(lookupQb.comment).toHaveBeenCalledWith(expect.stringContaining('@cross-org:'));
      // FlowRun and Flow are tenant-scoped — their deletes must carry the marker.
      expect(flowRunDeleteQb.from).toHaveBeenCalledWith(FlowRun);
      expect(flowRunDeleteQb.comment).toHaveBeenCalledWith(expect.stringContaining('@cross-org:'));
      expect(flowDeleteQb.from).toHaveBeenCalledWith(Flow);
      expect(flowDeleteQb.comment).toHaveBeenCalledWith(expect.stringContaining('@cross-org:'));
      // FlowVersion is not tenant-scoped — plain em.delete is fine.
      expect(emDelete).toHaveBeenCalledWith(FlowVersion, { flowId: FAKE_FLOW_ID });
    });

    it('cleans up ephemeral flow on run.timedOut (same path as run.failed)', async () => {
      // svc-34-F6: seed the set so the handler does not short-circuit.
      (service as unknown as { ephemeralFlowIds: Set<string> }).ephemeralFlowIds.add(FAKE_FLOW_ID);

      // run.timedOut must trigger the same cleanup as run.failed — the ephemeral
      // flow must not be orphaned on timeout.
      const ephemeralFlow: Partial<Flow> = {
        flowId: FAKE_FLOW_ID,
        organizationId: ORG_ID,
        isEphemeralTestRun: true,
      };
      const readQb = makeQbMock(ephemeralFlow);
      flowRead.createQueryBuilder.mockReturnValue(readQb);

      const lookupQb = makeQbMock(ephemeralFlow);
      const flowRunDeleteQb = makeQbMock(null);
      const flowDeleteQb = makeQbMock(null);
      const emDelete = jest.fn().mockResolvedValue({ affected: 1, raw: {} });

      dataSource.transaction.mockImplementationOnce(async (cb: (em: unknown) => Promise<unknown>) => {
        const fakeEm = {
          createQueryBuilder: jest.fn().mockReturnValueOnce(lookupQb).mockReturnValueOnce(flowRunDeleteQb).mockReturnValueOnce(flowDeleteQb),
          delete: emDelete,
        };
        return cb(fakeEm);
      });

      // Simulate the handler being called with a timedOut payload (same shape as failed)
      await service.onRunTerminal({ flowId: FAKE_FLOW_ID });

      // Transaction must have been called (ephemeral flow cleanup)
      expect(dataSource.transaction).toHaveBeenCalled();
    });

    it('is a no-op for non-ephemeral flows', async () => {
      const realFlow: Partial<Flow> = {
        flowId: FAKE_FLOW_ID,
        organizationId: ORG_ID,
        isEphemeralTestRun: false,
      };
      flowRead.createQueryBuilder.mockReturnValue(makeQbMock(realFlow));

      await service.onRunTerminal({ flowId: FAKE_FLOW_ID });

      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('is a no-op when flow is not found', async () => {
      flowRead.createQueryBuilder.mockReturnValue(makeQbMock(null));

      await service.onRunTerminal({ flowId: 'no-such-flow' });

      expect(dataSource.transaction).not.toHaveBeenCalled();
    });
  });

  // ─── sweepOrphans() ───────────────────────────────────────────────────────

  describe('sweepOrphans()', () => {
    it('calls deleteEphemeralFlow for each orphaned ephemeral flow', async () => {
      const orphan1: Partial<Flow> = { flowId: 'orphan-1', isEphemeralTestRun: true };
      const orphan2: Partial<Flow> = { flowId: 'orphan-2', isEphemeralTestRun: true };

      const qb = makeQbMock([orphan1, orphan2]);
      const orphanRepo = { createQueryBuilder: jest.fn().mockReturnValue(qb) };
      dataSource.getRepository.mockReturnValue(orphanRepo);

      const deleteSpy = jest.spyOn(service, 'deleteEphemeralFlow').mockResolvedValue(undefined);

      await service.sweepOrphans();

      // Sweep is cross-org by design — must carry the @cross-org marker so the
      // dev-only MissingOrgFilter guard doesn't throw.
      expect(qb.comment).toHaveBeenCalledWith(expect.stringContaining('@cross-org:'));
      expect(qb.where).toHaveBeenCalledWith(expect.stringContaining('isEphemeralTestRun'), { flag: true });
      expect(qb.andWhere).toHaveBeenCalledWith(expect.stringContaining('createdDate'), expect.objectContaining({ cutoff: expect.any(Date) as Date }));
      expect(deleteSpy).toHaveBeenCalledTimes(2);
      expect(deleteSpy).toHaveBeenCalledWith('orphan-1');
      expect(deleteSpy).toHaveBeenCalledWith('orphan-2');
    });

    it('is a no-op when there are no orphans', async () => {
      const qb = makeQbMock([]);
      const orphanRepo = { createQueryBuilder: jest.fn().mockReturnValue(qb) };
      dataSource.getRepository.mockReturnValue(orphanRepo);

      const deleteSpy = jest.spyOn(service, 'deleteEphemeralFlow').mockResolvedValue(undefined);

      await service.sweepOrphans();

      expect(deleteSpy).not.toHaveBeenCalled();
    });
  });
});
