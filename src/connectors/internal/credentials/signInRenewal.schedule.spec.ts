import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { DataSource, Repository } from 'typeorm';
import { ScheduleModule, SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { ConnectorInstance } from '@kineticflux/shared-dto';
import { IB_REDIS_CLIENT } from '../../../runEvents/services/runEvents.service.js';
import { RedisLeaderLockService } from '../../../shared/redisLeaderLock.js';
import { ShutdownCoordinator } from '../../../shared/shutdownCoordinator.js';
import { ConnectorInstanceInternalService } from '../connectorInstanceInternal.service.js';
import { SignInEndedException } from '../mintErrorClassifier.js';
import { ReconnectException } from './helpers.js';
import { RENEWALS_PER_VENDOR_AND_MINUTE, SIGN_INS_TO_KEEP, SignInRenewalSchedule } from './signInRenewal.schedule.js';
import { ALL_MATERIALISER_ENTRIES } from './vendors/index.js';

const START = Date.parse('2026-03-01T00:00:00Z');
const HOUR = 3_600_000;

describe('SignInRenewalSchedule (D125)', () => {
  function build(due: Array<{ id: string; vendor: string }>) {
    let now = START;
    const marks = new Map<string, number>();
    const redis = {
      mget: (keys: string[]) => Promise.resolve(keys.map((key) => ((marks.get(key) ?? 0) > now ? '1' : null))),
      set: (key: string, _value: string, _ex: string, seconds: number) => Promise.resolve(void marks.set(key, now + seconds * 1_000)),
    };
    const rows = due.map(({ id, vendor }) => ({ connectorInstanceId: id, organizationId: 'org', secretRefId: `secret-${id}`, vendor }));
    const query = jest.fn((_sql: string, [, , after]: [string, Date, number]) => Promise.resolve([...new Set(rows.map(({ vendor }) => vendor))].flatMap((name) => rows.filter(({ vendor }) => vendor === name).slice(after, after + 500))));
    const update = jest.fn().mockResolvedValue({ affected: 1 });
    const shutdown = new ShutdownCoordinator();
    const asked: string[] = [];
    const keepSignIn = jest.fn((_instance: ConnectorInstance): Promise<void> => Promise.resolve());
    const lock = { acquire: jest.fn().mockResolvedValue(true), release: jest.fn().mockResolvedValue(undefined) };
    const findOne = jest.fn(({ where }: { where: { connectorInstanceId: string } }) => Promise.resolve({ connectorInstanceId: where.connectorInstanceId } as ConnectorInstance | null));
    const job = new SignInRenewalSchedule(
      { query } as unknown as DataSource,
      { findOne, update } as unknown as Repository<ConnectorInstance>,
      redis as unknown as Redis,
      lock as unknown as RedisLeaderLockService,
      {
        keepSignIn: (instance: ConnectorInstance) => {
          asked.push(instance.connectorInstanceId);
          return keepSignIn(instance);
        },
      } as unknown as ConnectorInstanceInternalService,
      shutdown,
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
    return { job, at, keepSignIn, lock, query, warn, findOne, update, shutdown };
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
    const { at, keepSignIn } = build([
      { id: 'a', vendor: 'linear' },
      { id: 'b', vendor: 'linear' },
      { id: 'z', vendor: 'zoom' },
    ]);
    keepSignIn.mockImplementation(({ connectorInstanceId }) => (connectorInstanceId === 'z' ? Promise.resolve() : Promise.reject(new ServiceUnavailableException())));
    expect((await at(0)).sort()).toEqual(['a', 'z']);
    expect(await at(1 / 60)).toEqual(['b']);
    expect(await at(0.9)).toEqual([]);
    expect(await at(1)).toEqual(['a']);
  });

  it('a sign-in that is over is shown in the list, is asked for again after a day, and does not stop the next connection', async () => {
    const { at, keepSignIn, warn, update } = build([
      { id: 'a', vendor: 'linear' },
      { id: 'b', vendor: 'linear' },
    ]);
    const over = new ReconnectException('of the connection', 'again', { cause: new SignInEndedException('secret detail') });
    keepSignIn.mockImplementation(({ connectorInstanceId }) => (connectorInstanceId === 'a' ? Promise.reject(over) : Promise.resolve()));
    expect(await at(0)).toEqual(['a', 'b']);
    expect(await at(23)).toEqual([]);
    expect(await at(24)).toEqual(['a', 'b']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('sign in again'), { connectorInstanceId: 'a', organizationId: 'org', vendor: 'linear', status: 400 });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret detail');
    // Only the one that was tried: another one with this secret can have the right client ID (svc-1030-02).
    expect(update.mock.calls[0]).toEqual([
      { connectorInstanceId: 'a', organizationId: 'org', secretRefId: 'secret-a' },
      { lastTestStatus: 'FAILED', lastTestedAt: expect.any(Date) as unknown, metadata: expect.any(Function) as unknown },
    ]);
  });

  it('another refusal, such as of our own app, is no fault of the sign-in: again the next day, and no mark', async () => {
    const { at, keepSignIn, update } = build([{ id: 'a', vendor: 'outreach' }]);
    keepSignIn.mockRejectedValue(new BadRequestException('invalid_client'));
    expect(await at(0)).toEqual(['a']);
    expect(await at(23)).toEqual([]);
    expect(await at(24)).toEqual(['a']);
    expect(update).not.toHaveBeenCalled();
  });

  it('many that have nothing to renew do not keep the others out', async () => {
    const { at, query } = build([...Array.from({ length: 1_000 }, (_, i) => ({ id: `n${i}`, vendor: 'google' })), { id: 'late', vendor: 'google' }]);
    for (let minute = 0; minute < 1_000 / RENEWALS_PER_VENDOR_AND_MINUTE; minute++) await at(minute / 60);
    query.mockClear();
    expect(await at(1_000 / RENEWALS_PER_VENDOR_AND_MINUTE / 60)).toEqual(['late']);
    expect(query).toHaveBeenCalledTimes(3);
  });

  // From the pages that the entries name. One that is left out would end unseen.
  it('knows how long the sign-in of each vendor lives', () => {
    expect(Object.fromEntries(SIGN_INS_TO_KEEP.map(({ authType, vendor, days }) => [vendor ?? authType, days]))).toEqual({
      ADROLL_OAUTH2: 365,
      AIRTABLE_OAUTH2: 60,
      DOCUSIGN_OAUTH2: 30,
      GOOGLE_OAUTH2: 180,
      JIRA_OAUTH2: 90,
      LINEAR_OAUTH2: 30,
      MICROSOFT_OAUTH2: 90,
      outreach: 14,
      PINTEREST_OAUTH2: 60,
      QUICKBOOKS_OAUTH2: 100,
      RINGCENTRAL_OAUTH2: 7,
      XERO_OAUTH2: 60,
      ZOOM_OAUTH2: 90,
    });
    expect(ALL_MATERIALISER_ENTRIES.filter((entry) => 'refreshTokenDays' in entry && !entry.renewsStoredToken)).toEqual([]);
    // These do not end for want of use, or no renewal prolongs them. The last three sign in with a client secret.
    const others = ALL_MATERIALISER_ENTRIES.filter((entry) => entry.renewsStoredToken && !entry.refreshTokenDays).map(({ authType, vendor }) => vendor ?? authType);
    expect(others.sort()).toEqual(['GUSTO_OAUTH2', 'LINKEDIN_OAUTH2', 'SQUARE_OAUTH2', 'greenhouse', 'helpscout', 'zuora']);
  });

  describe('the server stops', () => {
    it('it waits for a renewal that runs, and begins no other (7f0796b3)', async () => {
      const saved: string[] = [];
      const app = await Test.createTestingModule({
        imports: [ScheduleModule.forRoot()],
        providers: [
          SignInRenewalSchedule,
          ShutdownCoordinator,
          { provide: getDataSourceToken(), useValue: { query: () => Promise.resolve(['a', 'b'].map((id) => ({ connectorInstanceId: id, organizationId: 'o', secretRefId: id, vendor: 'linear' }))) } },
          { provide: getRepositoryToken(ConnectorInstance), useValue: { findOne: ({ where }: { where: ConnectorInstance }) => Promise.resolve(where) } },
          { provide: IB_REDIS_CLIENT, useValue: { mget: () => Promise.resolve([null, null]), set: () => Promise.resolve('OK') } },
          { provide: RedisLeaderLockService, useValue: { acquire: () => Promise.resolve(true), release: () => Promise.resolve() } },
          { provide: ConnectorInstanceInternalService, useValue: { keepSignIn: ({ connectorInstanceId }: ConnectorInstance) => new Promise<void>((resolve) => setTimeout(() => resolve(void saved.push(connectorInstanceId)), 600)) } },
        ],
      }).compile();
      await app.init();
      void app.get(SchedulerRegistry).getCronJob('sign-in-renewal').fireOnTick();
      await new Promise((resolve) => setTimeout(resolve, 100));
      await app.close();
      expect(saved).toEqual(['a']);
    });

    it('nothing begins afterwards', async () => {
      const { job, lock, shutdown } = build([{ id: 'a', vendor: 'linear' }]);
      await shutdown.closePhase('consumer');
      await job.tick();
      expect(lock.acquire).not.toHaveBeenCalled();
    });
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
