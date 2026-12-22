import { TriggerMessageIngest } from './triggerMessageIngest.service.js';
import { PostCommitEnqueueError } from '../../runs/exceptions/postCommitEnqueue.exception.js';
import { RunAlreadyExistsError } from '../../runs/exceptions/runAlreadyExists.exception.js';
import { RunTriggerENUM, RunPriorityTierENUM } from '@kineticflux/shared-dto';

const TRIGGER = { triggerId: 'trg-1', organizationId: 'org-1', flowId: 'flow-1', vertexId: 'vx-1' };
const MESSAGE = { id: 'topic-0-5', body: { a: 1 }, metadata: { offset: '5' } };

const KEY = 'kf:poll-dedup:trg-1:topic-0-5';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface EnqueueArg {
  flowRunId?: string;
}

/** Redis and the runs table as they behave together, so crashes can be played through. */
function makeDeps() {
  const store = new Map<string, string>();
  const runs = new Set<string>();
  const redis = {
    set: jest.fn((key: string, value: string, _ex: 'EX', _ttl: number, _nx: 'NX'): Promise<'OK' | null> => {
      if (store.has(key)) return Promise.resolve(null);
      store.set(key, value);
      return Promise.resolve('OK');
    }),
    getex: jest.fn((key: string, _ex: 'EX', _ttl: number): Promise<string | null> => Promise.resolve(store.get(key) ?? null)),
    incr: jest.fn().mockResolvedValue(1),
    expire: jest.fn().mockResolvedValue(1),
  };
  const enqueue = {
    enqueue: jest.fn((input: EnqueueArg): Promise<void> => {
      if (input.flowRunId) {
        if (runs.has(input.flowRunId)) return Promise.reject(new RunAlreadyExistsError(input.flowRunId));
        runs.add(input.flowRunId);
      }
      return Promise.resolve();
    }),
    runExists: jest.fn((_org: string, id: string) => Promise.resolve(runs.has(id))),
  };
  const svc = new TriggerMessageIngest(redis as never, enqueue as never);
  return { store, runs, redis, enqueue, svc };
}

describe('TriggerMessageIngest', () => {
  it('reserves a run id then enqueues one run under it with the vertex-keyed input', async () => {
    const { store, redis, enqueue, svc } = makeDeps();
    await expect(svc.ingest(TRIGGER, MESSAGE, RunTriggerENUM.STREAMING)).resolves.toBe('ENQUEUED');
    const flowRunId = store.get(KEY);
    expect(flowRunId).toMatch(UUID);
    expect(redis.set).toHaveBeenCalledWith(KEY, flowRunId, 'EX', 86_400, 'NX');
    expect(enqueue.enqueue).toHaveBeenCalledWith({
      organizationId: 'org-1',
      flowId: 'flow-1',
      flowRunId,
      triggeredBy: RunTriggerENUM.STREAMING,
      triggerId: 'trg-1',
      // Names the FIRING trigger vertex so enqueue() does not re-key this
      // payload under a FlowInputTrigger the flow may also contain.
      triggerVertexId: 'vx-1',
      inputs: { 'vx-1': { messageId: 'topic-0-5', body: { a: 1 }, metadata: { offset: '5' } } },
      priorityTier: RunPriorityTierENUM.DEFAULT,
    });
  });

  it('returns DUPLICATE without enqueuing when the run exists, and remembers the message for longer', async () => {
    const { redis, enqueue, svc } = makeDeps();
    await svc.ingest(TRIGGER, MESSAGE, RunTriggerENUM.POLLING);
    await expect(svc.ingest(TRIGGER, MESSAGE, RunTriggerENUM.POLLING)).resolves.toBe('DUPLICATE');
    expect(enqueue.enqueue).toHaveBeenCalledTimes(1);
    expect(redis.getex).toHaveBeenCalledWith(KEY, 'EX', 86_400);
  });

  // The old marker said "seen" before the run existed: a crash in between made the
  // redelivery a duplicate, and the message was acknowledged without a run.
  it('creates the run on redelivery when the first delivery crashed before the commit', async () => {
    const { store, runs, svc } = makeDeps();
    store.set(KEY, '01890000-0000-7000-8000-000000000001');
    await expect(svc.ingest(TRIGGER, MESSAGE, RunTriggerENUM.POLLING)).resolves.toBe('ENQUEUED');
    expect([...runs]).toEqual(['01890000-0000-7000-8000-000000000001']);
  });

  it('returns DUPLICATE when another delivery commits the run in the meantime', async () => {
    const { enqueue, svc } = makeDeps();
    enqueue.enqueue.mockRejectedValue(new RunAlreadyExistsError('run-1'));
    await expect(svc.ingest(TRIGGER, MESSAGE, RunTriggerENUM.POLLING)).resolves.toBe('DUPLICATE');
  });

  it('treats a marker of an older release as seen', async () => {
    const { store, enqueue, svc } = makeDeps();
    store.set(KEY, '1');
    await expect(svc.ingest(TRIGGER, MESSAGE, RunTriggerENUM.POLLING)).resolves.toBe('DUPLICATE');
    expect(enqueue.enqueue).not.toHaveBeenCalled();
  });

  it('falls through and enqueues when the dedup check itself fails (at-least-once over drop)', async () => {
    const { redis, enqueue, svc } = makeDeps();
    redis.set.mockRejectedValue(new Error('redis down'));
    await expect(svc.ingest(TRIGGER, MESSAGE, RunTriggerENUM.POLLING)).resolves.toBe('ENQUEUED');
    expect(enqueue.enqueue).toHaveBeenCalledTimes(1);
  });

  // The connection was lost before the answer came, so it is not known whether the
  // reservation was made (runner-185-01).
  it('a reservation that was made, but not answered, still prevents a second run', async () => {
    const { redis, store, enqueue, svc } = makeDeps();
    redis.set.mockImplementationOnce((key: string, id: string) => {
      store.set(key, id);
      return Promise.reject(new Error('Connection is closed.'));
    });
    await expect(svc.ingest(TRIGGER, MESSAGE, RunTriggerENUM.STREAMING)).resolves.toBe('ENQUEUED');
    await expect(svc.ingest(TRIGGER, MESSAGE, RunTriggerENUM.STREAMING)).resolves.toBe('DUPLICATE');
    expect(enqueue.enqueue).toHaveBeenCalledTimes(1);
  });

  it('rethrows when enqueue fails, and the redelivery gets the run', async () => {
    const { enqueue, svc } = makeDeps();
    enqueue.enqueue.mockRejectedValueOnce(new Error('db down'));
    await expect(svc.ingest(TRIGGER, MESSAGE, RunTriggerENUM.STREAMING)).rejects.toThrow('db down');
    await expect(svc.ingest(TRIGGER, MESSAGE, RunTriggerENUM.STREAMING)).resolves.toBe('ENQUEUED');
  });

  it('does not throw when the run was committed but not queued — a redelivery would run it twice', async () => {
    const { enqueue, svc } = makeDeps();
    enqueue.enqueue.mockRejectedValue(new PostCommitEnqueueError('run-1', new Error('Connection is closed.')));
    await expect(svc.ingest(TRIGGER, MESSAGE, RunTriggerENUM.STREAMING)).resolves.toBe('ENQUEUED');
  });

  it('counts deliveries that left the message in its source; an unavailable Redis counts as 0', async () => {
    const { redis, svc } = makeDeps();
    redis.incr.mockResolvedValueOnce(4);
    await expect(svc.countUnsettledDelivery('trg-1', 'm')).resolves.toBe(4);
    expect(redis.expire).toHaveBeenCalledWith('kf:poll-dedup:attempts:trg-1:m', 86_400);
    redis.incr.mockRejectedValueOnce(new Error('redis down'));
    await expect(svc.countUnsettledDelivery('trg-1', 'm')).resolves.toBe(0);
  });
});
