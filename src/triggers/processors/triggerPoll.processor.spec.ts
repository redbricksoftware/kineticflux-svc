import type { Job } from 'bullmq';
import { DelayedError } from 'bullmq';
import type { ShutdownCoordinator } from '../../shared/shutdownCoordinator.js';
import type { PollJobData, TriggerPollScheduler } from '../services/triggerPollScheduler.service.js';
import type { PollAdmission, TriggerPollGate } from '../services/triggerPollGate.service.js';
import { defaultPollsPerOrg, POLL_CONCURRENCY } from '../services/triggerPollGate.service.js';
import { TriggerPollProcessor } from './triggerPoll.processor.js';

describe('TriggerPollProcessor', () => {
  const release = jest.fn().mockResolvedValue(undefined);
  const enter = jest.fn<Promise<PollAdmission>, [string, string, string]>();
  const executePoll = jest.fn();
  const moveToDelayed = jest.fn();
  const processor = new TriggerPollProcessor({ executePoll } as unknown as TriggerPollScheduler, { enter } as unknown as TriggerPollGate, {} as unknown as ShutdownCoordinator);
  const job = { id: 'job-1', data: { triggerId: 't-1', organizationId: 'org-1' }, moveToDelayed } as unknown as Job<PollJobData>;

  beforeEach(() => {
    jest.clearAllMocks();
    executePoll.mockResolvedValue(undefined);
    enter.mockResolvedValue({ outcome: 'RUN', waitedMs: 700, release });
  });

  // One long poll on an empty queue takes 20 s: at BullMQ's default of 1 a few
  // idle triggers would hold up every tenant (runner-110-02).
  it('polls several triggers at a time per pod', () => {
    expect(Reflect.getMetadata('bullmq:worker_metadata', TriggerPollProcessor)).toMatchObject({ concurrency: POLL_CONCURRENCY });
    expect(POLL_CONCURRENCY).toBeGreaterThan(1);
  });

  it.each([
    [1, 1],
    [2, 1],
    [4, 3],
    [10, 4],
  ])('leaves a place to the other organizations: of %i, one has %i at most', (concurrency, expected) => {
    expect(defaultPollsPerOrg(concurrency, true)).toBe(expected);
  });

  it.each([1, 4, 10])('gives the only organization all %i places', (concurrency) => {
    expect(defaultPollsPerOrg(concurrency, false)).toBe(concurrency);
  });

  it('polls, then gives its place back', async () => {
    await processor.process(job, 'token');
    expect(enter).toHaveBeenCalledWith('org-1', 't-1', 'job-1');
    expect(executePoll).toHaveBeenCalledWith('t-1', 'org-1', 700);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('gives its place back and does not fail the job when the poll throws', async () => {
    executePoll.mockRejectedValue(new Error('db down'));
    await expect(processor.process(job, 'token')).resolves.toBeUndefined();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('drops the job when the trigger is being polled already', async () => {
    enter.mockResolvedValue({ outcome: 'SKIP' });
    await processor.process(job, 'token');
    expect(executePoll).not.toHaveBeenCalled();
    expect(moveToDelayed).not.toHaveBeenCalled();
  });

  it('leaves its worker slot and asks again soon when the organization is at its limit', async () => {
    enter.mockResolvedValue({ outcome: 'WAIT', ahead: 50 });
    const before = Date.now();
    await expect(processor.process(job, 'token')).rejects.toBeInstanceOf(DelayedError);
    expect(moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'token');
    const at = (moveToDelayed.mock.calls[0] as [number])[0];
    expect(at - before).toBeGreaterThanOrEqual(1_000);
    expect(at - before).toBeLessThanOrEqual(5_000);
    expect(executePoll).not.toHaveBeenCalled();
  });

  // A place that came free stays empty until its next user asks (svc-906-02).
  it.each([
    [0, 500],
    [3, 500],
    [4, 1_000],
    [90, 2_000],
  ])('asks again sooner the closer it is to its turn (%s ahead): %s ms', async (ahead, ms) => {
    enter.mockResolvedValue({ outcome: 'WAIT', ahead });
    const before = Date.now();
    await expect(processor.process(job, 'token')).rejects.toBeInstanceOf(DelayedError);
    const at = (moveToDelayed.mock.calls[0] as [number])[0];
    expect(Math.abs(at - before - ms)).toBeLessThan(200);
  });

  it('does not poll while Redis gives no answer', async () => {
    enter.mockRejectedValue(new Error('Command timed out'));
    await expect(processor.process(job, 'token')).resolves.toBeUndefined();
    expect(executePoll).not.toHaveBeenCalled();
  });
});
