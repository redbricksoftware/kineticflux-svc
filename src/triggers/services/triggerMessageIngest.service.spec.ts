import { TriggerMessageIngest } from './triggerMessageIngest.service.js';
import { PostCommitEnqueueError } from '../../runs/exceptions/postCommitEnqueue.exception.js';
import { RunTriggerENUM, RunPriorityTierENUM } from '@kineticflux/shared-dto';

const TRIGGER = { triggerId: 'trg-1', organizationId: 'org-1', flowId: 'flow-1', vertexId: 'vx-1' };
const MESSAGE = { id: 'topic-0-5', body: { a: 1 }, metadata: { offset: '5' } };

function makeDeps() {
  const redis = { set: jest.fn().mockResolvedValue('OK'), del: jest.fn().mockResolvedValue(1) };
  const enqueue = { enqueue: jest.fn().mockResolvedValue(undefined) };
  const svc = new TriggerMessageIngest(redis as never, enqueue as never);
  return { redis, enqueue, svc };
}

describe('TriggerMessageIngest', () => {
  it('claims the dedup marker then enqueues one run with the vertex-keyed input', async () => {
    const { redis, enqueue, svc } = makeDeps();
    await expect(svc.ingest(TRIGGER, MESSAGE, RunTriggerENUM.STREAMING)).resolves.toBe('ENQUEUED');
    expect(redis.set).toHaveBeenCalledWith('kf:poll-dedup:trg-1:topic-0-5', '1', 'EX', 86_400, 'NX');
    expect(enqueue.enqueue).toHaveBeenCalledWith({
      organizationId: 'org-1',
      flowId: 'flow-1',
      triggeredBy: RunTriggerENUM.STREAMING,
      triggerId: 'trg-1',
      // Names the FIRING trigger vertex so enqueue() does not re-key this
      // payload under a FlowInputTrigger the flow may also contain.
      triggerVertexId: 'vx-1',
      inputs: { 'vx-1': { messageId: 'topic-0-5', body: { a: 1 }, metadata: { offset: '5' } } },
      priorityTier: RunPriorityTierENUM.DEFAULT,
    });
  });

  it('returns DUPLICATE without enqueuing when the marker is already claimed', async () => {
    const { redis, enqueue, svc } = makeDeps();
    redis.set.mockResolvedValue(null);
    await expect(svc.ingest(TRIGGER, MESSAGE, RunTriggerENUM.POLLING)).resolves.toBe('DUPLICATE');
    expect(enqueue.enqueue).not.toHaveBeenCalled();
  });

  it('falls through and enqueues when the dedup check itself fails (at-least-once over drop)', async () => {
    const { redis, enqueue, svc } = makeDeps();
    redis.set.mockRejectedValue(new Error('redis down'));
    await expect(svc.ingest(TRIGGER, MESSAGE, RunTriggerENUM.POLLING)).resolves.toBe('ENQUEUED');
    expect(enqueue.enqueue).toHaveBeenCalledTimes(1);
  });

  it('releases the marker and rethrows when enqueue fails', async () => {
    const { redis, enqueue, svc } = makeDeps();
    enqueue.enqueue.mockRejectedValue(new Error('db down'));
    await expect(svc.ingest(TRIGGER, MESSAGE, RunTriggerENUM.STREAMING)).rejects.toThrow('db down');
    expect(redis.del).toHaveBeenCalledWith('kf:poll-dedup:trg-1:topic-0-5');
  });

  it('keeps the marker and does not throw when the run was committed but not queued — a redelivery would run it twice', async () => {
    const { redis, enqueue, svc } = makeDeps();
    enqueue.enqueue.mockRejectedValue(new PostCommitEnqueueError('run-1', new Error('Connection is closed.')));
    await expect(svc.ingest(TRIGGER, MESSAGE, RunTriggerENUM.STREAMING)).resolves.toBe('ENQUEUED');
    expect(redis.del).not.toHaveBeenCalled();
  });

  it('swallows a failed marker release (redelivery-side dedup already gone)', async () => {
    const { redis, enqueue, svc } = makeDeps();
    enqueue.enqueue.mockRejectedValue(new Error('db down'));
    redis.del.mockRejectedValue(new Error('redis down too'));
    await expect(svc.ingest(TRIGGER, MESSAGE, RunTriggerENUM.STREAMING)).rejects.toThrow('db down');
  });
});
