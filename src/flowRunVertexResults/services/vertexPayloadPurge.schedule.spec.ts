import { type Redis } from 'ioredis';
import { type FlowRunVertexResultService } from './flowRunVertexResult.service.js';
import { type PlatformSettingsService } from '../../platform-settings/services/platform-settings.service.js';
import { VertexPayloadPurgeSchedule } from './vertexPayloadPurge.schedule.js';

describe('VertexPayloadPurgeSchedule', () => {
  function makeSchedule(
    opts: {
      purgePayloadsOlderThanDays?: jest.Mock;
      getInt?: jest.Mock;
      setReturns?: 'OK' | null;
    } = {},
  ) {
    const svc = {
      purgePayloadsOlderThanDays: opts.purgePayloadsOlderThanDays ?? jest.fn().mockResolvedValue(42),
    };
    // Use hasOwnProperty so an explicit `null` is not coerced by ??.
    const setReturns = Object.prototype.hasOwnProperty.call(opts, 'setReturns') ? opts.setReturns : 'OK';
    const redis = {
      set: jest.fn().mockResolvedValue(setReturns),
    };
    const settings = {
      getInt: opts.getInt ?? jest.fn().mockResolvedValue(30),
    };
    const sched = new VertexPayloadPurgeSchedule(svc as unknown as FlowRunVertexResultService, settings as unknown as PlatformSettingsService, redis as unknown as Redis);
    return { sched, svc, redis, settings };
  }

  it('acquires lock and purges when lock available', async () => {
    const { sched, svc, redis } = makeSchedule();

    const result = await sched.runOnce();

    expect(redis.set).toHaveBeenCalledWith('kf:cron:vertex-payload-purge', expect.any(String), 'EX', 3600, 'NX');
    expect(svc.purgePayloadsOlderThanDays).toHaveBeenCalledWith(30);
    expect(result).toEqual({ acquired: true, purged: 42 });
  });

  it('skips when lock held by another pod', async () => {
    const { sched, svc, redis } = makeSchedule({ setReturns: null });

    const result = await sched.runOnce();

    expect(redis.set).toHaveBeenCalledTimes(1);
    expect(svc.purgePayloadsOlderThanDays).not.toHaveBeenCalled();
    expect(result).toEqual({ acquired: false, purged: 0 });
  });

  it('reads retention days from PlatformSettingsService', async () => {
    const getInt = jest.fn().mockResolvedValue(60);
    const { sched, svc } = makeSchedule({ getInt });

    await sched.runOnce();

    expect(getInt).toHaveBeenCalledWith('vertex_payload_retention_days', 30);
    expect(svc.purgePayloadsOlderThanDays).toHaveBeenCalledWith(60);
  });

  it('clamps retention to [1, 730] — below floor', async () => {
    const getInt = jest.fn().mockResolvedValue(0);
    const { sched, svc } = makeSchedule({ getInt });

    await sched.runOnce();

    expect(svc.purgePayloadsOlderThanDays).toHaveBeenCalledWith(1);
  });

  it('clamps retention to [1, 730] — above ceiling', async () => {
    const getInt = jest.fn().mockResolvedValue(9999);
    const { sched, svc } = makeSchedule({ getInt });

    await sched.runOnce();

    expect(svc.purgePayloadsOlderThanDays).toHaveBeenCalledWith(730);
  });

  it('logs error and returns purged:0 when purge throws', async () => {
    const { sched, svc } = makeSchedule({
      purgePayloadsOlderThanDays: jest.fn().mockRejectedValue(new Error('db gone')),
    });

    const result = await sched.runOnce();

    expect(svc.purgePayloadsOlderThanDays).toHaveBeenCalled();
    expect(result).toEqual({ acquired: true, purged: 0 });
  });
});
