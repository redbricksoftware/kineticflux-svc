import { randomUUID } from 'node:crypto';
import { BadGatewayException, BadRequestException, ForbiddenException, HttpException, Logger, NotFoundException } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import { CreateUnsentUsage1781440000000 } from '../../migrations/1781440000000-CreateUnsentUsage.js';
import { UnsentUsage } from '../entities/unsent-usage.entity.js';
import type { UsageRecord } from '../usage/usageRecord.js';
import type { TokenUseService } from '../../token-use/services/tokenUse.service.js';
import type { TokenSvcClientService } from './token-svc-client.service.js';
import { UsageOutboxService } from './usageOutbox.service.js';

/** Against a database of its own that has nothing but the table. (D105) */
const DATABASE = `kfsvc_outbox_${randomUUID().slice(0, 8)}`;
const pg = {
  type: 'postgres' as const,
  host: process.env.DB_HOST ?? 'localhost',
  port: Number(process.env.DB_PORT ?? 5432),
  username: process.env.DB_USER ?? 'postgres',
  password: process.env.DB_PASSWORD ?? 'postgres',
};
const onServer = async (sql: string) => {
  const admin = await new DataSource({ ...pg, database: 'postgres' }).initialize();
  await admin.query(sql).finally(() => admin.destroy());
};

describe('UsageOutboxService (int, D105)', () => {
  let ds: DataSource;
  let post: jest.Mock<Promise<unknown>, [UsageRecord]>;
  let redis: { set: jest.Mock };
  const countOwnCall = jest.fn(() => Promise.resolve());
  let error: jest.SpyInstance;

  beforeAll(async () => {
    await onServer(`CREATE DATABASE "${DATABASE}"`);
    ds = await new DataSource({ ...pg, database: DATABASE, entities: [UnsentUsage], extra: { max: 20 } }).initialize();
    await ds.transaction((em) => new CreateUnsentUsage1781440000000().up(em.queryRunner!));
  });
  afterAll(async () => {
    await ds?.destroy();
    await onServer(`DROP DATABASE IF EXISTS "${DATABASE}" WITH (FORCE)`);
  });
  beforeEach(async () => {
    await ds.query(`TRUNCATE "unsent_usage"`);
    post = jest.fn<Promise<unknown>, [UsageRecord]>().mockResolvedValue({ creditHoldStatus: null });
    const seen = new Set<string>();
    redis = { set: jest.fn((key: string) => Promise.resolve(seen.has(key) ? null : (seen.add(key), 'OK'))) };
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const outbox = (repo = ds.getRepository(UnsentUsage)) => new UsageOutboxService(repo, { recordUsageAdmin: post } as unknown as TokenSvcClientService, redis as unknown as Redis, { countOwnCall } as unknown as TokenUseService);
  const usage = (over: Partial<UsageRecord> = {}): UsageRecord => ({
    orgId: randomUUID(),
    name: 'assist_turn',
    occurredAt: '2026-08-01T12:00:00.000Z',
    llm: 'anthropic',
    model: 'claude-sonnet-5-6',
    inputTokens: '1200',
    outputTokens: '340',
    idempotencyKey: randomUUID(),
    payer: { source: 'PLATFORM' },
    metadata: { conversationId: 'c' },
    ...over,
  });
  const rows = () => ds.getRepository(UnsentUsage).find({ order: { createdAt: 'ASC' } });
  const settle = async (service: UsageOutboxService, body: UsageRecord) => {
    const result = await (await service.send(body)).settled;
    // The row is brought up to date behind the answer.
    await new Promise((r) => setTimeout(r, 100));
    return result;
  };
  const due = () => ds.query<unknown>(`UPDATE "unsent_usage" SET "nextAttemptAt" = now() - interval '1 second'`);
  /** Seconds until the next attempt. */
  const wait = async () => Number((await ds.query<Array<{ s: string }>>(`SELECT EXTRACT(EPOCH FROM "nextAttemptAt" - now()) AS s FROM "unsent_usage"`))[0].s);

  it('has the row before the post, and none after it', async () => {
    const body = usage();
    let during: UnsentUsage[] = [];
    post.mockImplementation(async () => {
      during = await rows();
      return { creditHoldStatus: 'expired' };
    });
    expect(await settle(outbox(), body)).toEqual({ outcome: 'posted', creditHoldStatus: 'expired' });
    expect(during).toEqual([expect.objectContaining({ organizationId: body.orgId, idempotencyKey: body.idempotencyKey, vendor: 'anthropic', model: 'claude-sonnet-5-6', body, attempts: 0, lastFailure: null })]);
    expect(await rows()).toEqual([]);
  });

  it('answers once the row is there, before the post has ended', async () => {
    let end!: () => void;
    post.mockReturnValue(new Promise((resolve) => (end = () => resolve({ creditHoldStatus: null }))));
    const from = Date.now();
    const { settled } = await outbox().send(usage());
    expect(Date.now() - from).toBeLessThan(1_000);
    expect(await rows()).toHaveLength(1);
    end();
    await expect(settled).resolves.toMatchObject({ outcome: 'posted' });
  });

  it.each([
    ['an outage', new BadGatewayException('down'), 60, 3_600],
    ['a refusal, as for a model without a price', new BadRequestException('Unknown model'), 900, 21_600],
  ])('keeps the usage through %s, and sends the same until it is taken', async (_what, failure, first, most) => {
    const service = outbox();
    const body = usage();
    post.mockRejectedValue(failure);
    expect(await settle(service, body)).toEqual({ outcome: 'waiting', error: failure });
    expect(await wait()).toBeGreaterThan(first - 5);
    expect(await wait()).toBeLessThanOrEqual(first);

    // Not before its time.
    await service.sweep();
    expect(post).toHaveBeenCalledTimes(1);

    await due();
    await service.sweep();
    expect(await rows()).toEqual([expect.objectContaining({ attempts: 2, lastFailure: expect.any(String) as string })]);
    expect(await wait()).toBeGreaterThan(2 * first - 5);
    await ds.query(`UPDATE "unsent_usage" SET "attempts" = 5000`);
    await due();
    await service.sweep();
    expect(await wait()).toBeGreaterThan(most - 5);
    expect(await wait()).toBeLessThanOrEqual(most);

    post.mockResolvedValue({ creditHoldStatus: null });
    await due();
    await service.sweep();
    expect(await rows()).toEqual([]);
    expect(post.mock.calls.map(([sent]) => sent)).toEqual([body, body, body, body]);
  });

  it('does not call usage lost whose row is there a little later (svc-1014-05)', async () => {
    const repo = ds.getRepository(UnsentUsage);
    const slow = Object.assign(Object.create(repo) as typeof repo, {
      query: async (sql: string, params: unknown[]) => {
        if (sql.startsWith('INSERT')) await new Promise((r) => setTimeout(r, 2_500));
        return repo.query<unknown>(sql, params);
      },
    });
    const failure = new BadGatewayException('down');
    post.mockRejectedValue(failure);
    const from = Date.now();
    const { settled } = await outbox(slow).send(usage());
    expect(Date.now() - from).toBeLessThan(2_400);
    expect(await settled).toEqual({ outcome: 'waiting', error: failure });
    expect(await rows()).toHaveLength(1);
  });

  it('sends a row once when two servers sweep at the same moment', async () => {
    post.mockRejectedValue(new BadGatewayException('down'));
    for (let i = 0; i < 20; i++) await settle(outbox(), usage());
    await due();
    post.mockClear();
    post.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({ creditHoldStatus: null }), 5)));
    await Promise.all([outbox().sweep(), outbox().sweep(), outbox().sweep()]);
    const keys = post.mock.calls.map(([sent]) => sent.idempotencyKey);
    expect(keys).toHaveLength(20);
    expect(new Set(keys).size).toBe(20);
    expect(await rows()).toEqual([]);
  });

  it('is sent by another server when the one that wrote it is gone', async () => {
    post.mockReturnValue(new Promise(() => undefined));
    await outbox().send(usage());
    post.mockClear();
    await outbox().sweep();
    expect(post).not.toHaveBeenCalled();
    await due();
    post.mockResolvedValue({ creditHoldStatus: null });
    await outbox().sweep();
    expect(await rows()).toEqual([]);
  });

  it('ends the sweep at an outage, but not at what concerns one row alone', async () => {
    const service = outbox();
    post.mockRejectedValue(new BadGatewayException('down'));
    for (let i = 0; i < 3; i++) await settle(service, usage());
    await due();
    post.mockClear();
    await service.sweep();
    expect(post).toHaveBeenCalledTimes(1);
    await due();
    post.mockClear();
    post.mockRejectedValue(new NotFoundException('unknown organization'));
    await service.sweep();
    expect(post).toHaveBeenCalledTimes(3);
    expect(await rows()).toHaveLength(3);
  });

  it.each([
    ['suspended', new ForbiddenException('Organization is suspended')],
    ['sends too many a second', new HttpException('Too many requests', 429)],
  ])('leaves out an organization that %s, and sends what the others have', async (_what, refused) => {
    const [busy, other] = [randomUUID(), randomUUID()];
    const service = outbox();
    post.mockRejectedValue(new BadGatewayException('down'));
    for (const orgId of [busy, busy, busy, other]) await settle(service, usage({ orgId }));
    await ds.query(`UPDATE "unsent_usage" SET "nextAttemptAt" = "createdAt" - interval '1 hour'`);
    post.mockReset().mockImplementation(({ orgId }) => (orgId === busy ? Promise.reject(refused) : Promise.resolve({ creditHoldStatus: null })));
    await service.sweep();
    expect(post.mock.calls.map(([{ orgId }]) => orgId)).toEqual([busy, other]);
    expect((await rows()).map((r) => r.organizationId)).toEqual([busy, busy, busy]);
    // Only the one that was tried waits longer.
    expect((await rows()).filter((r) => r.nextAttemptAt.getTime() > Date.now())).toHaveLength(1);
  });

  it('posts also when the database is away, and says that the usage is lost if that fails, too', async () => {
    const away = { query: jest.fn().mockRejectedValue(new Error('no database')), delete: jest.fn() } as never;
    await expect(settle(outbox(away), usage())).resolves.toMatchObject({ outcome: 'posted' });
    post.mockRejectedValue(new BadGatewayException('down'));
    await expect(settle(outbox(away), usage())).resolves.toMatchObject({ outcome: 'lost' });
    expect(error).toHaveBeenCalledWith(expect.stringContaining('could not be kept'));
  });

  it('does not hold up an answer for a slow database', async () => {
    const locked = ds.createQueryRunner();
    await locked.startTransaction();
    await locked.query(`LOCK TABLE "unsent_usage" IN ACCESS EXCLUSIVE MODE`);
    // An answer that waits would wait for ever: the lock goes in any case.
    const unlock = setTimeout(() => void locked.commitTransaction(), 5_000);
    const from = Date.now();
    const { settled } = await outbox().send(usage());
    await expect(settled).resolves.toMatchObject({ outcome: 'posted' });
    const took = Date.now() - from;
    clearTimeout(unlock);
    if (locked.isTransactionActive) await locked.commitTransaction();
    await locked.release();
    expect(took).toBeLessThan(4_000);
    // The row came after the post, and is removed all the same.
    await new Promise((r) => setTimeout(r, 200));
    expect(await rows()).toEqual([]);
  });

  it('calls for staff once a model: at once for a refusal, after an hour for an outage', async () => {
    const service = outbox();
    const alerts = () => error.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith('usage_not_charged'));
    post.mockRejectedValue(new BadRequestException('Unknown model'));
    await settle(service, usage({ model: 'new-1' }));
    await settle(service, usage({ model: 'new-1' }));
    await settle(service, usage({ model: 'new-2' }));
    expect(alerts()).toEqual([expect.stringContaining('model=new-1:'), expect.stringContaining('model=new-2:')]);

    await ds.query(`TRUNCATE "unsent_usage"`);
    post.mockRejectedValue(new BadGatewayException('down'));
    await settle(service, usage({ model: 'known' }));
    expect(alerts()).toHaveLength(2);
    await ds.query(`UPDATE "unsent_usage" SET "createdAt" = now() - interval '61 minutes'`);
    await due();
    await service.sweep();
    expect(alerts()[2]).toContain('model=known:');
  });

  it('counts what waits by vendor and model', async () => {
    post.mockRejectedValue(new BadGatewayException('down'));
    for (const model of ['a', 'a', 'b']) await settle(outbox(), usage({ model }));
    expect((await outbox().waiting()).sort((x, y) => y.count - x.count)).toEqual([
      { vendor: 'anthropic', model: 'a', count: 2 },
      { vendor: 'anthropic', model: 'b', count: 1 },
    ]);
  });

  it('has a table that is not thrown away with unsent usage in it', async () => {
    const migration = new CreateUnsentUsage1781440000000();
    post.mockRejectedValue(new BadGatewayException('down'));
    await settle(outbox(), usage());
    await expect(ds.transaction((em) => migration.down(em.queryRunner!))).rejects.toThrow(/has not taken/);
    await ds.query(`DELETE FROM "unsent_usage"`);
    await ds.transaction((em) => migration.down(em.queryRunner!));
    await ds.transaction((em) => migration.up(em.queryRunner!));
    expect(await rows()).toEqual([]);
  });
});
