import { Logger } from '@nestjs/common';
import { metrics } from '@opentelemetry/api';
import type { Repository } from 'typeorm';
import type { FlowRun } from '@kineticflux/shared-dto/runs/flowRun.entity';
import type { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';

import { StoppedComputeSchedule } from './stoppedCompute.schedule.js';

describe('StoppedComputeSchedule (D117)', () => {
  const add = jest.fn();
  const rows = ['a', 'b'].map((organizationId) => ({ organizationId, stops: 30, minutes: 1800, allowance: 600 }));
  const setUp = (acquire: () => Promise<boolean>, query: jest.Mock = jest.fn().mockResolvedValue(rows)) => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    return { warn, error, query, sut: new StoppedComputeSchedule({ query } as unknown as Repository<FlowRun>, { acquire } as unknown as RedisLeaderLockService) };
  };
  beforeEach(() => {
    add.mockClear();
    jest.spyOn(metrics, 'getMeter').mockReturnValue({ createCounter: () => ({ add }) } as unknown as ReturnType<typeof metrics.getMeter>);
  });
  afterEach(() => jest.restoreAllMocks());

  it('says and counts each organization once', async () => {
    const { sut, warn } = setUp(() => Promise.resolve(true));
    await sut.watch();
    expect(warn.mock.calls.map(([line]) => String(line))).toEqual([expect.stringMatching(/org=a: 1800 free minutes in 30 .* 600$/), expect.stringContaining('org=b')]);
    expect(add).toHaveBeenCalledTimes(2);
  });

  it('leaves it to the server that has the lock', async () => {
    const { sut, query } = setUp(() => Promise.resolve(false));
    await sut.watch();
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    ['Redis', () => Promise.reject(new Error('gone')), undefined],
    ['the database', () => Promise.resolve(true), jest.fn().mockRejectedValue(new Error('gone'))],
  ])('does not throw without %s', async (_what, acquire, query) => {
    const { sut, error } = setUp(acquire, query);
    await expect(sut.watch()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
    expect(add).not.toHaveBeenCalled();
  });
});
