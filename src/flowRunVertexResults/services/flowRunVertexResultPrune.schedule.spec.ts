import { type Redis } from 'ioredis';
import { type FlowRunVertexResultService } from './flowRunVertexResult.service.js';
import { FlowRunVertexResultPruneSchedule, clampRetentionDays } from './flowRunVertexResultPrune.schedule.js';

describe('clampRetentionDays', () => {
  it('defaults to 90 when env var is missing or invalid', () => {
    expect(clampRetentionDays(undefined)).toBe(90);
    expect(clampRetentionDays('')).toBe(90);
    expect(clampRetentionDays('not-a-number')).toBe(90);
    expect(clampRetentionDays('-1')).toBe(90);
  });

  it('clamps below the floor (7 days)', () => {
    expect(clampRetentionDays('1')).toBe(7);
    expect(clampRetentionDays('6')).toBe(7);
  });

  it('clamps above the ceiling (730 days)', () => {
    expect(clampRetentionDays('5000')).toBe(730);
    expect(clampRetentionDays('731')).toBe(730);
  });

  it('passes through values within the band', () => {
    expect(clampRetentionDays('30')).toBe(30);
    expect(clampRetentionDays('365')).toBe(365);
  });

  it('truncates fractional values', () => {
    expect(clampRetentionDays('30.9')).toBe(30);
  });
});

describe('FlowRunVertexResultPruneSchedule', () => {
  function makeSchedule(
    opts: {
      pruneOlderThanDays?: jest.Mock;
      setReturns?: 'OK' | null;
    } = {},
  ) {
    const svc = { pruneOlderThanDays: opts.pruneOlderThanDays ?? jest.fn().mockResolvedValue(7) };
    // Use Object.prototype.hasOwnProperty so an explicit `null` is not coerced
    // back to 'OK' by ??.
    const setReturns = Object.prototype.hasOwnProperty.call(opts, 'setReturns') ? opts.setReturns : 'OK';
    const redis = {
      set: jest.fn().mockResolvedValue(setReturns),
    };
    const sched = new FlowRunVertexResultPruneSchedule(svc as unknown as FlowRunVertexResultService, 90, redis as unknown as Redis);
    return { sched, svc, redis };
  }

  it('acquires the SETNX lock with EX TTL and runs the prune', async () => {
    const { sched, svc, redis } = makeSchedule();
    const result = await sched.runOnce();
    expect(redis.set).toHaveBeenCalledWith('kf:cron:flow-run-vertex-result-prune', expect.any(String), 'EX', 3600, 'NX');
    expect(svc.pruneOlderThanDays).toHaveBeenCalledWith(90);
    expect(result).toEqual({ acquired: true, deleted: 7 });
  });

  it('skips the prune when another pod holds the lock (SET NX returns null)', async () => {
    const { sched, svc, redis } = makeSchedule({ setReturns: null });
    const result = await sched.runOnce();
    expect(svc.pruneOlderThanDays).not.toHaveBeenCalled();
    expect(redis.set).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ acquired: false, deleted: 0 });
  });

  it('logs and swallows errors from the prune so the cron does not crash the process', async () => {
    const { sched, svc } = makeSchedule({
      pruneOlderThanDays: jest.fn().mockRejectedValue(new Error('boom')),
    });
    const result = await sched.runOnce();
    expect(svc.pruneOlderThanDays).toHaveBeenCalled();
    expect(result).toEqual({ acquired: true, deleted: 0 });
  });
});
