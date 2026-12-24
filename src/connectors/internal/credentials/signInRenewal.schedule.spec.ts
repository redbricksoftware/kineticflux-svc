import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { Redis } from 'ioredis';
import type { DataSource, Repository } from 'typeorm';
import type { RedisLeaderLockService } from '../../../shared/redisLeaderLock.js';
import type { ConnectorInstanceInternalService } from '../connectorInstanceInternal.service.js';
import { RENEWALS_PER_VENDOR_AND_MINUTE, SignInRenewalSchedule } from './signInRenewal.schedule.js';

const START = Date.parse('2026-03-01T00:00:00Z');
const HOUR = 3_600_000;

describe('SignInRenewalSchedule (D125)', () => {
  function build(due: Array<{ id: string; vendor: string; days?: number }>) {
    let now = START;
    const marks = new Map<string, number>();
    const redis = {
      mget: (keys: string[]) => Promise.resolve(keys.map((key) => ((marks.get(key) ?? 0) > now ? '1' : null))),
      set: (key: string, _value: string, _ex: string, seconds: number) => Promise.resolve(void marks.set(key, now + seconds * 1_000)),
    };
    const query = jest.fn().mockResolvedValue(due.map(({ id, vendor, days = 30 }) => ({ connectorInstanceId: id, organizationId: 'org', secretRefId: `secret-${id}`, vendor, days })));
    const asked: string[] = [];
    const renewStoredToken = jest.fn((_instance: ConnectorInstance): Promise<void> => Promise.resolve());
    const lock = { acquire: jest.fn().mockResolvedValue(true), release: jest.fn().mockResolvedValue(undefined) };
    const findOne = jest.fn(({ where }: { where: { connectorInstanceId: string } }) => Promise.resolve({ connectorInstanceId: where.connectorInstanceId } as ConnectorInstance | null));
    const job = new SignInRenewalSchedule(
      { query } as unknown as DataSource,
      { findOne } as unknown as Repository<ConnectorInstance>,
      redis as unknown as Redis,
      lock as unknown as RedisLeaderLockService,
      {
        renewStoredToken: (instance: ConnectorInstance) => {
          asked.push(instance.connectorInstanceId);
          return renewStoredToken(instance);
        },
      } as unknown as ConnectorInstanceInternalService,
    );
    const warn = jest.spyOn((job as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger, 'warn').mockImplementation(() => undefined);
    jest.spyOn((job as unknown as { logger: { error: (...args: unknown[]) => void } }).logger, 'error').mockImplementation(() => undefined);
    /** The connections that are renewed when it is that many hours after the start. */
    const at = async (hours: number): Promise<string[]> => {
      now = START + hours * HOUR;
      asked.length = 0;
      await job.renewDue(new Date(now));
      return [...asked];
    };
    return { job, at, renewStoredToken, lock, query, warn, findOne };
  }
  afterEach(() => jest.restoreAllMocks());

  it('renews some of each vendor in a minute, and the next ones in the next', async () => {
    const many = Array.from({ length: RENEWALS_PER_VENDOR_AND_MINUTE + 2 }, (_, i) => ({ id: `l${i}`, vendor: 'linear' }));
    const { at } = build([...many, { id: 'z', vendor: 'zoom' }]);
    expect((await at(0)).sort()).toEqual(['l0', 'l1', 'l2', 'l3', 'l4', 'z']);
    expect(await at(1 / 60)).toEqual(['l5', 'l6']);
    expect(await at(2 / 60)).toEqual([]);
  });

  it('an outage of the vendor: no more of it in that minute, and the same one again after an hour', async () => {
    const { at, renewStoredToken } = build([
      { id: 'a', vendor: 'linear' },
      { id: 'b', vendor: 'linear' },
      { id: 'z', vendor: 'zoom' },
    ]);
    renewStoredToken.mockImplementation(({ connectorInstanceId }) => (connectorInstanceId === 'z' ? Promise.resolve() : Promise.reject(new ServiceUnavailableException())));
    expect((await at(0)).sort()).toEqual(['a', 'z']);
    expect(await at(1 / 60)).toEqual(['b']);
    expect(await at(0.9)).toEqual([]);
    expect(await at(1)).toEqual(['a']);
  });

  it('a refusal is not asked for again before the refresh token is over, and does not stop the next connection', async () => {
    const { at, renewStoredToken, warn } = build([
      { id: 'a', vendor: 'linear' },
      { id: 'b', vendor: 'linear' },
    ]);
    renewStoredToken.mockImplementation(({ connectorInstanceId }) => (connectorInstanceId === 'a' ? Promise.reject(new BadRequestException('secret detail')) : Promise.resolve()));
    expect(await at(0)).toEqual(['a', 'b']);
    expect(await at(9 * 24)).toEqual(['b']);
    expect(await at(10 * 24)).toEqual(['a', 'b']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('sign in again'), { connectorInstanceId: 'a', organizationId: 'org', vendor: 'linear', status: 400 });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret detail');
  });

  it('a connection that was deleted meanwhile is left out', async () => {
    const { at, findOne } = build([{ id: 'a', vendor: 'linear' }]);
    findOne.mockResolvedValue(null);
    expect(await at(0)).toEqual([]);
  });

  it.each([
    ['another server is at it', () => Promise.resolve(false)],
    ['Redis does not answer', () => Promise.reject(new Error('down'))],
  ])('does nothing when %s', async (_name, acquire) => {
    const { job, lock, query } = build([{ id: 'a', vendor: 'linear' }]);
    lock.acquire.mockImplementation(acquire);
    await job.tick();
    expect(query).not.toHaveBeenCalled();
    expect(lock.release).not.toHaveBeenCalled();
  });

  it('gives the lock back, also after an error', async () => {
    const { job, lock, query } = build([]);
    query.mockRejectedValue(new Error('down'));
    await job.tick();
    expect(lock.release).toHaveBeenCalledTimes(1);
  });
});
