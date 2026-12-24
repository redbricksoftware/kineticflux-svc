import { getQueueToken } from '@nestjs/bullmq';
import { ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun, RunStatusENUM, RunTriggerENUM, RunPriorityTierENUM, Flow } from '@kineticflux/shared-dto';
import type { Relation } from 'typeorm';
import { type EntityManager, Repository, UpdateResult } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { RUN_CANCEL_REQUEST_TTL_SECONDS, runCancelRequestKey } from '../../shared/runCancelRequest.js';
import { ShutdownCoordinator } from '../../shared/shutdownCoordinator.js';
import { RunsCancelService } from './runsCancel.service.js';

function makeRun(overrides: Partial<FlowRun> = {}): FlowRun {
  return {
    flowRunId: 'fr-1',
    organizationId: 'org-1',
    flowId: 'flow-1',
    flow: { flowId: 'flow-1', name: 'Test Flow' } as unknown as Relation<Flow>,
    inputs: {},
    status: RunStatusENUM.QUEUED,
    triggeredBy: RunTriggerENUM.API,
    priorityTier: RunPriorityTierENUM.DEFAULT,
    attempt: 1,
    maxRetries: 3,
    autoRetry: true,
    actorUserId: null,
    parentFlowRunId: null,
    result: null,
    error: null,
    timeoutSeconds: null,
    workerId: null,
    startedAt: null,
    finishedAt: null,
    heartbeatAt: null,
    ...overrides,
  } as FlowRun;
}

const USER = '99999999-9999-4999-8999-999999999999';

describe('RunsCancelService', () => {
  let service: RunsCancelService;
  let runsRepo: jest.Mocked<Pick<Repository<FlowRun>, 'update' | 'findOne'>> & { manager?: EntityManager };
  let runsReadRepo: jest.Mocked<Pick<Repository<FlowRun>, never>>;
  const redisClient = { publish: jest.fn() };
  const queues = {
    'runs-default': { getBackend: () => ({ client: Promise.resolve(redisClient) }), remove: jest.fn(), name: 'runs-default' },
    'runs-high': { getBackend: () => ({ client: Promise.resolve(redisClient) }), remove: jest.fn(), name: 'runs-high' },
    'runs-low': { getBackend: () => ({ client: Promise.resolve(redisClient) }), remove: jest.fn(), name: 'runs-low' },
  };
  const events = { sendMessage: jest.fn(), sendAndWait: jest.fn() };
  const sharedRedis = { set: jest.fn() };
  const notified = jest.fn();

  beforeEach(async () => {
    redisClient.publish.mockReset();
    queues['runs-default'].remove.mockReset();
    queues['runs-high'].remove.mockReset();
    queues['runs-low'].remove.mockReset();
    events.sendMessage.mockReset();
    events.sendAndWait.mockReset().mockResolvedValue(undefined);
    sharedRedis.set.mockReset().mockResolvedValue('OK');

    runsRepo = {
      update: jest.fn(() => Promise.resolve({ affected: 1 } as unknown as UpdateResult)) as unknown as jest.Mocked<Pick<Repository<FlowRun>, 'update'>>['update'],
      findOne: jest.fn(),
      manager: { connection: { query: notified } } as unknown as EntityManager,
    };
    notified.mockReset();
    runsReadRepo = {};

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        RunsCancelService,
        { provide: getRepositoryToken(FlowRun), useValue: runsRepo },
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: runsReadRepo },
        { provide: getQueueToken('runs-default'), useValue: queues['runs-default'] },
        { provide: getQueueToken('runs-high'), useValue: queues['runs-high'] },
        { provide: getQueueToken('runs-low'), useValue: queues['runs-low'] },
        { provide: KFEventEmitterV2, useValue: events },
        { provide: SHARED_REDIS_CLIENT, useValue: sharedRedis },
        ShutdownCoordinator,
      ],
    }).compile();

    service = moduleRef.get(RunsCancelService);
  });

  it('throws ForbiddenException when run is not in the org', async () => {
    runsRepo.findOne.mockResolvedValueOnce(null);

    await expect(service.cancel('org-1', 'fr-missing', USER)).rejects.toThrow(ForbiddenException);

    expect(redisClient.publish).not.toHaveBeenCalled();
    expect(runsRepo.update).not.toHaveBeenCalled();
    expect(events.sendMessage).not.toHaveBeenCalled();
  });

  it.each([RunStatusENUM.SUCCEEDED, RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED])('throws ConflictException when run is in terminal status %s', async (status) => {
    runsRepo.findOne.mockResolvedValueOnce(makeRun({ status }));

    await expect(service.cancel('org-1', 'fr-1', USER)).rejects.toThrow(ConflictException);

    expect(redisClient.publish).not.toHaveBeenCalled();
    expect(runsRepo.update).not.toHaveBeenCalled();
    expect(events.sendMessage).not.toHaveBeenCalled();
  });

  it('cancels a QUEUED run: writes CANCELLED + finishedAt, removes job, publishes, emits event', async () => {
    runsRepo.findOne.mockResolvedValueOnce(makeRun({ status: RunStatusENUM.QUEUED }));

    const result = await service.cancel('org-1', 'fr-1', USER);

    expect(redisClient.publish).toHaveBeenCalledWith('run:fr-1:cancel', '1');
    expect(queues['runs-default'].remove).toHaveBeenCalledWith('fr-1');
    expect(queues['runs-high'].remove).toHaveBeenCalledWith('fr-1');
    expect(queues['runs-low'].remove).toHaveBeenCalledWith('fr-1');

    expect(runsRepo.update).toHaveBeenCalledTimes(1);
    const [where, patch] = runsRepo.update.mock.calls[0];
    expect(where).toEqual({ flowRunId: 'fr-1', organizationId: 'org-1', status: RunStatusENUM.QUEUED });
    expect(patch.status).toBe(RunStatusENUM.CANCELLED);
    expect(patch.finishedAt).toBeInstanceOf(Date);

    expect(events.sendMessage).toHaveBeenCalledWith('run.cancelled', {
      organizationId: 'org-1',
      flowId: 'flow-1',
      flowName: 'Test Flow',
      flowRunId: 'fr-1',
      errorType: null,
      errorMessage: null,
      actorUserId: USER,
    });

    expect(result).toEqual({ flowRunId: 'fr-1', status: RunStatusENUM.CANCELLED });
  });

  it('cancels a RUNNING run: publishes + removes job, writes only a row that is QUEUED again, does NOT emit (worker owns terminal — M12)', async () => {
    runsRepo.findOne.mockResolvedValueOnce(makeRun({ status: RunStatusENUM.RUNNING }));
    runsRepo.update.mockResolvedValueOnce({ affected: 0 } as unknown as UpdateResult);

    const result = await service.cancel('org-1', 'fr-1', USER);

    expect(redisClient.publish).toHaveBeenCalledWith('run:fr-1:cancel', '1');
    expect(queues['runs-default'].remove).toHaveBeenCalledWith('fr-1');
    expect(runsRepo.update.mock.calls.map(([where]) => where)).toEqual([{ flowRunId: 'fr-1', organizationId: 'org-1', status: RunStatusENUM.QUEUED }]);

    // The terminal-event bridge emits run.cancelled when the worker observes the
    // abort and writes CANCELLED — emitting here too would double-emit (M12).
    expect(events.sendMessage).not.toHaveBeenCalled();

    // Status returned reflects current DB state (worker will transition).
    expect(result).toEqual({ flowRunId: 'fr-1', status: RunStatusENUM.RUNNING });
  });

  it('RUNNING run whose attempt failed and is QUEUED for a retry by the time the Stop is out: cancels it', async () => {
    runsRepo.findOne.mockResolvedValueOnce(makeRun({ status: RunStatusENUM.RUNNING }));

    await expect(service.cancel('org-1', 'fr-1', USER)).resolves.toEqual({ flowRunId: 'fr-1', status: RunStatusENUM.CANCELLED });

    // Only after the message: until then the worker may still look for it itself.
    expect(redisClient.publish.mock.invocationCallOrder[0]).toBeLessThan(runsRepo.update.mock.invocationCallOrder[0]);
    expect(events.sendMessage).toHaveBeenCalledTimes(1);
    expect(events.sendMessage).toHaveBeenCalledWith('run.cancelled', expect.objectContaining({ flowRunId: 'fr-1' }));
  });

  it('QUEUED run the worker just took to RUNNING (affected===0): no clobber, no emit (H2 TOCTOU)', async () => {
    runsRepo.findOne.mockResolvedValueOnce(makeRun({ status: RunStatusENUM.QUEUED }));
    // The guarded update matches zero rows because the worker advanced the row
    // to RUNNING between our read and write.
    runsRepo.update.mockResolvedValueOnce({ affected: 0 } as unknown as UpdateResult);

    const result = await service.cancel('org-1', 'fr-1', USER);

    // We attempted the guarded write...
    expect(runsRepo.update).toHaveBeenCalledTimes(1);
    const [where] = runsRepo.update.mock.calls[0];
    expect(where).toEqual({ flowRunId: 'fr-1', organizationId: 'org-1', status: RunStatusENUM.QUEUED });
    // ...but did not emit, and report the run as RUNNING (worker owns it).
    expect(events.sendMessage).not.toHaveBeenCalled();
    expect(result).toEqual({ flowRunId: 'fr-1', status: RunStatusENUM.RUNNING });
  });

  it('emits run.cancelled with the full RunTerminalEventPayload shape', async () => {
    const flowRunId = 'fr-1';
    const organizationId = 'org-1';
    const flowId = 'flow-1';
    runsRepo.findOne.mockResolvedValueOnce(
      makeRun({
        flowRunId,
        organizationId,
        flowId,
        status: RunStatusENUM.QUEUED,
        flow: { flowId, name: 'Demo Flow' } as unknown as Relation<Flow>,
      }),
    );
    runsRepo.update.mockResolvedValueOnce({ affected: 1 } as unknown as UpdateResult);

    await service.cancel(organizationId, flowRunId, USER);

    expect(events.sendMessage).toHaveBeenCalledWith('run.cancelled', {
      organizationId,
      flowId,
      flowName: 'Demo Flow',
      flowRunId,
      errorType: null,
      errorMessage: null,
      actorUserId: USER,
    });
  });

  // With a real Postgres, several servers and a TERM: runsReconciler.queuedSweep.int-spec.ts.
  it('announces the runs that the database cancelled, in batches, and goes on when one fails (svc-924-01, svc-929-02)', async () => {
    const waiting = Array.from({ length: 120 }, (_, i) => ({ flowRunId: `fr-${i}`, organizationId: 'org-1', flowId: 'flow-1', flowName: 'Gone' }));
    const told: string[] = [];
    const query = jest.fn((sql: string, [arg]: [number | string[]]) => {
      if (sql.includes('DELETE')) told.push(...(arg as string[]));
      return Promise.resolve(sql.includes('LIMIT') ? waiting.splice(0, arg as number) : []);
    });
    Object.assign(runsRepo, { manager: { query } });
    let open = 0;
    let most = 0;
    queues['runs-default'].remove.mockImplementation(async () => {
      most = Math.max(most, ++open);
      await new Promise((r) => setImmediate(r));
      open--;
    });
    queues['runs-high'].remove.mockRejectedValueOnce(new Error('no answer'));
    events.sendAndWait.mockRejectedValueOnce(new Error('no listener'));
    await service.announceCancelled();
    expect(events.sendAndWait).toHaveBeenCalledTimes(120);
    expect(events.sendAndWait).toHaveBeenLastCalledWith('run.cancelled', { flowRunId: 'fr-119', organizationId: 'org-1', flowId: 'flow-1', flowName: 'Gone', errorType: null, errorMessage: null, actorUserId: null });
    expect(told).toHaveLength(120);
    expect(queues['runs-low'].remove).toHaveBeenCalledTimes(120);
    expect(most).toBeGreaterThan(10);
    expect(most).toBeLessThanOrEqual(50);
  });

  it('does not throw when the database is away, and goes on at the next call (svc-927-02)', async () => {
    const query = jest.fn().mockRejectedValueOnce(new Error('connection lost')).mockResolvedValue([]);
    Object.assign(runsRepo, { manager: { query } });
    await service.announceCancelled();
    expect(events.sendAndWait).not.toHaveBeenCalled();
    await service.announceCancelled();
    expect(query).toHaveBeenCalledTimes(2);
  });

  // An agent only learns of a cancel from its heartbeat. (svc-003-04, D17)
  describe('a run that an on-prem agent executes', () => {
    const agentRun = (status: RunStatusENUM) => makeRun({ status, executionTargetAgentId: 'agent-1' });
    const flagged = () => expect(sharedRedis.set).toHaveBeenCalledWith(runCancelRequestKey('fr-1'), USER, 'EX', RUN_CANCEL_REQUEST_TTL_SECONDS);

    it('RUNNING: records the request for the next heartbeat and leaves the outcome to the agent', async () => {
      runsRepo.findOne.mockResolvedValueOnce(agentRun(RunStatusENUM.RUNNING));
      runsRepo.update.mockResolvedValueOnce({ affected: 0 } as unknown as UpdateResult);
      await expect(service.cancel('org-1', 'fr-1', USER)).resolves.toEqual({ flowRunId: 'fr-1', status: RunStatusENUM.RUNNING });
      flagged();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('RUNNING, then re-queued for a retry before the write: cancels the queued attempt', async () => {
      runsRepo.findOne.mockResolvedValueOnce(agentRun(RunStatusENUM.RUNNING));
      await expect(service.cancel('org-1', 'fr-1', USER)).resolves.toEqual({ flowRunId: 'fr-1', status: RunStatusENUM.CANCELLED });
      expect(runsRepo.update.mock.calls[0][0]).toMatchObject({ status: RunStatusENUM.QUEUED });
      expect(events.sendMessage).toHaveBeenCalledTimes(1);
      // It may have been sent to the agent already, by the server that has its stream.
      expect(notified).toHaveBeenCalledWith('SELECT pg_notify($1, $2)', ['agent_changes', JSON.stringify({ kind: 'run_ended', agentId: 'agent-1', flowRunId: 'fr-1' })]);
    });

    it('QUEUED: records the request BEFORE the write, so an agent that wins the race still learns of it', async () => {
      runsRepo.findOne.mockResolvedValueOnce(agentRun(RunStatusENUM.QUEUED));
      await service.cancel('org-1', 'fr-1', USER);
      flagged();
      expect(sharedRedis.set.mock.invocationCallOrder[0]).toBeLessThan(runsRepo.update.mock.invocationCallOrder[0]);
    });

    it('says so when the request could not be recorded, instead of reporting a cancel nobody will see', async () => {
      runsRepo.findOne.mockResolvedValueOnce(agentRun(RunStatusENUM.RUNNING));
      runsRepo.update.mockResolvedValueOnce({ affected: 0 } as unknown as UpdateResult);
      sharedRedis.set.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      await expect(service.cancel('org-1', 'fr-1', USER)).rejects.toThrow(ServiceUnavailableException);
    });

    it('still cancels a QUEUED run when the request could not be recorded', async () => {
      runsRepo.findOne.mockResolvedValueOnce(agentRun(RunStatusENUM.QUEUED));
      sharedRedis.set.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      await expect(service.cancel('org-1', 'fr-1', USER)).resolves.toMatchObject({ status: RunStatusENUM.CANCELLED });
    });
  });

  // With Redis down BullMQ parks its commands: they do not fail, they wait.
  describe('when the queue does not answer', () => {
    const never = new Promise<never>(() => undefined);
    beforeEach(() => {
      jest.useFakeTimers();
      for (const q of Object.values(queues)) q.remove.mockReturnValue(never);
      redisClient.publish.mockReturnValue(never);
    });
    afterEach(() => jest.useRealTimers());

    const settle = async (p: Promise<unknown>) => {
      const outcome = p.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      await jest.advanceTimersByTimeAsync(2_100);
      return Promise.race([outcome, Promise.resolve('still waiting')]);
    };

    it('RUNNING cloud run: says within two seconds that the worker was not told', async () => {
      runsRepo.findOne.mockResolvedValueOnce(makeRun({ status: RunStatusENUM.RUNNING }));
      runsRepo.update.mockResolvedValueOnce({ affected: 0 } as unknown as UpdateResult);
      expect(await settle(service.cancel('org-1', 'fr-1', USER))).toEqual({ error: expect.any(ServiceUnavailableException) as unknown });
    });

    it('QUEUED cloud run: is cancelled all the same, because no worker claims a CANCELLED row', async () => {
      runsRepo.findOne.mockResolvedValueOnce(makeRun({ status: RunStatusENUM.QUEUED }));
      expect(await settle(service.cancel('org-1', 'fr-1', USER))).toEqual({ value: { flowRunId: 'fr-1', status: RunStatusENUM.CANCELLED } });
    });

    it('agent run: does not touch the queue, which never holds one', async () => {
      runsRepo.findOne.mockResolvedValueOnce(makeRun({ status: RunStatusENUM.RUNNING, executionTargetAgentId: 'agent-1' }));
      runsRepo.update.mockResolvedValueOnce({ affected: 0 } as unknown as UpdateResult);
      expect(await settle(service.cancel('org-1', 'fr-1', USER))).toEqual({ value: { flowRunId: 'fr-1', status: RunStatusENUM.RUNNING } });
      expect(redisClient.publish).not.toHaveBeenCalled();
      expect(queues['runs-default'].remove).not.toHaveBeenCalled();
    });
  });

  it('RUNNING cloud run: a publish that fails is not reported as a cancel', async () => {
    runsRepo.findOne.mockResolvedValueOnce(makeRun({ status: RunStatusENUM.RUNNING }));
    runsRepo.update.mockResolvedValueOnce({ affected: 0 } as unknown as UpdateResult);
    redisClient.publish.mockRejectedValueOnce(new Error('Connection is closed.'));
    await expect(service.cancel('org-1', 'fr-1', USER)).rejects.toThrow(ServiceUnavailableException);
  });

  // A worker that has taken the run subscribes only a moment later. It then reads the record.
  it('cloud run: records the request BEFORE the publish, for a worker that does not listen yet', async () => {
    runsRepo.findOne.mockResolvedValueOnce(makeRun({ status: RunStatusENUM.RUNNING }));
    await service.cancel('org-1', 'fr-1', USER);
    expect(sharedRedis.set).toHaveBeenCalledWith(runCancelRequestKey('fr-1'), USER, 'EX', RUN_CANCEL_REQUEST_TTL_SECONDS);
    expect(sharedRedis.set.mock.invocationCallOrder[0]).toBeLessThan(redisClient.publish.mock.invocationCallOrder[0]);
  });

  it('RUNNING cloud run: a request that could not be recorded is published all the same, and reported', async () => {
    runsRepo.findOne.mockResolvedValueOnce(makeRun({ status: RunStatusENUM.RUNNING }));
    runsRepo.update.mockResolvedValueOnce({ affected: 0 } as unknown as UpdateResult);
    sharedRedis.set.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(service.cancel('org-1', 'fr-1', USER)).rejects.toThrow(ServiceUnavailableException);
    expect(redisClient.publish).toHaveBeenCalledTimes(1);
  });

  it('survives queue.remove rejecting (job already active, etc.)', async () => {
    runsRepo.findOne.mockResolvedValueOnce(makeRun({ status: RunStatusENUM.QUEUED }));
    queues['runs-default'].remove.mockRejectedValueOnce(new Error('job is active'));

    const result = await service.cancel('org-1', 'fr-1', USER);

    expect(result.status).toBe(RunStatusENUM.CANCELLED);
    expect(events.sendMessage).toHaveBeenCalledWith('run.cancelled', expect.any(Object));
  });
});

describe('RunsCancelService — tier-aware Redis publish (HIGH-2)', () => {
  // Each tier gets its OWN Redis client mock so we can assert which one fired.
  const defaultClient = { publish: jest.fn() };
  const highClient = { publish: jest.fn() };
  const lowClient = { publish: jest.fn() };

  const queues = {
    'runs-default': { getBackend: () => ({ client: Promise.resolve(defaultClient) }), remove: jest.fn(), name: 'runs-default' },
    'runs-high': { getBackend: () => ({ client: Promise.resolve(highClient) }), remove: jest.fn(), name: 'runs-high' },
    'runs-low': { getBackend: () => ({ client: Promise.resolve(lowClient) }), remove: jest.fn(), name: 'runs-low' },
  };

  const events = { sendMessage: jest.fn() };
  const sharedRedis = { set: jest.fn() };
  let runsRepo: { update: jest.Mock; findOne: jest.Mock };
  let runsReadRepo: Record<string, never>;
  let service: RunsCancelService;

  beforeEach(async () => {
    defaultClient.publish.mockReset();
    highClient.publish.mockReset();
    lowClient.publish.mockReset();
    for (const q of Object.values(queues)) q.remove.mockReset();
    events.sendMessage.mockReset();
    sharedRedis.set.mockReset().mockResolvedValue('OK');

    runsRepo = { update: jest.fn().mockResolvedValue({ affected: 0 }), findOne: jest.fn() };
    runsReadRepo = {};

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        RunsCancelService,
        { provide: getRepositoryToken(FlowRun), useValue: runsRepo },
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: runsReadRepo },
        { provide: getQueueToken('runs-default'), useValue: queues['runs-default'] },
        { provide: getQueueToken('runs-high'), useValue: queues['runs-high'] },
        { provide: getQueueToken('runs-low'), useValue: queues['runs-low'] },
        { provide: KFEventEmitterV2, useValue: events },
        { provide: SHARED_REDIS_CLIENT, useValue: sharedRedis },
        ShutdownCoordinator,
      ],
    }).compile();

    service = moduleRef.get(RunsCancelService);
  });

  it('HIGH tier RUNNING run: publish goes to high-tier client, NOT default', async () => {
    runsRepo.findOne.mockResolvedValueOnce(makeRun({ status: RunStatusENUM.RUNNING, priorityTier: RunPriorityTierENUM.HIGH }));

    await service.cancel('org-1', 'fr-1', USER);

    expect(highClient.publish).toHaveBeenCalledWith('run:fr-1:cancel', '1');
    expect(defaultClient.publish).not.toHaveBeenCalled();
    expect(lowClient.publish).not.toHaveBeenCalled();
  });

  it('LOW tier RUNNING run: publish goes to low-tier client, NOT default', async () => {
    runsRepo.findOne.mockResolvedValueOnce(makeRun({ status: RunStatusENUM.RUNNING, priorityTier: RunPriorityTierENUM.LOW }));

    await service.cancel('org-1', 'fr-1', USER);

    expect(lowClient.publish).toHaveBeenCalledWith('run:fr-1:cancel', '1');
    expect(defaultClient.publish).not.toHaveBeenCalled();
    expect(highClient.publish).not.toHaveBeenCalled();
  });

  it('DEFAULT tier RUNNING run: publish goes to default-tier client', async () => {
    runsRepo.findOne.mockResolvedValueOnce(makeRun({ status: RunStatusENUM.RUNNING, priorityTier: RunPriorityTierENUM.DEFAULT }));

    await service.cancel('org-1', 'fr-1', USER);

    expect(defaultClient.publish).toHaveBeenCalledWith('run:fr-1:cancel', '1');
    expect(highClient.publish).not.toHaveBeenCalled();
    expect(lowClient.publish).not.toHaveBeenCalled();
  });
});
