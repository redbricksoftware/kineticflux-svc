/** WebhookDeliveryPruneService against a real Postgres (svc-1001-04). Run via `npm run test:int`. */
import { config as loadEnv } from 'dotenv';
loadEnv();

import { MODULE_METADATA } from '@nestjs/common/constants.js';
import { CronExpression } from '@nestjs/schedule';
import { DataSource, type Repository } from 'typeorm';
import { Flow, FlowRun, FlowVersion, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, User, uuidv7, WebhookDelivery, WebhookDeliveryResultENUM, WebhookDirectionENUM } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { installMissingOrgFilterGuard } from '../../assist/guards/missing-org-filter.guard.js';
import type { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';
import { TriggersModule } from '../triggers.module.js';
import { WebhookDeliveryPruneService } from './webhookDeliveryPrune.service.js';

describe('WebhookDeliveryPruneService — integration', () => {
  let ds: DataSource;
  let repo: Repository<WebhookDelivery>;
  let organizationId: string;
  let userId: string;
  let flowId: string;
  let flowVersionId: string;
  const lock = { acquire: jest.fn(), acquireOrRenew: jest.fn() };
  let service: WebhookDeliveryPruneService;

  beforeAll(async () => {
    ds = await new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: process.env.DB_NAME ?? 'kineticflux',
      entities: ENTITIES,
    }).initialize();
    installMissingOrgFilterGuard(ds);
    repo = ds.getRepository(WebhookDelivery);
    const unique = uuidv7();
    ({ organizationId } = await ds.getRepository(Organization).save({ name: 'prune', slug: `prune-${unique}` }));
    ({ userId } = await ds.getRepository(User).save({ emailOrUserName: `prune-${unique}@example.test`, name: 'Prune', userVerified: true }));
    ({ flowId } = await ds.getRepository(Flow).save({ organizationId, name: 'prune', isActive: true }));
    const version = await ds.getRepository(FlowVersion).save({ organizationId, flowId, versionNumber: 1, data: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } }, createdByUserId: userId });
    flowVersionId = version.flowVersionId;
  });
  afterAll(async () => {
    await repo.delete({ organizationId });
    await ds.getRepository(FlowRun).delete({ organizationId });
    await ds.getRepository(FlowVersion).delete({ organizationId });
    await ds.getRepository(Flow).delete({ organizationId });
    await ds.getRepository(User).delete({ userId });
    await ds.getRepository(Organization).delete({ organizationId });
    await ds.destroy();
  });
  beforeEach(async () => {
    await repo.delete({ organizationId });
    lock.acquire.mockReset().mockResolvedValue(true);
    lock.acquireOrRenew.mockReset().mockResolvedValue(true);
    service = new WebhookDeliveryPruneService(repo, lock as unknown as RedisLeaderLockService);
  });

  const row = async (daysAgo: number, more: Partial<WebhookDelivery> = {}): Promise<string> => {
    const { webhookDeliveryId } = await repo.save(repo.create({ organizationId, result: WebhookDeliveryResultENUM.ERROR, status: 500, receivedAt: new Date(Date.now() - daysAgo * 86_400_000), ...more }));
    return webhookDeliveryId;
  };
  const runWith = async (status: RunStatusENUM): Promise<string> => {
    const { flowRunId } = await ds.getRepository(FlowRun).save({ organizationId, flowId, flowVersionId, status, triggeredBy: RunTriggerENUM.WEBHOOK, priorityTier: RunPriorityTierENUM.DEFAULT, flowSnapshot: {}, inputs: {} } as Partial<FlowRun>);
    return flowRunId;
  };
  const left = async (): Promise<string[]> => (await repo.find({ where: { organizationId }, order: { receivedAt: 'ASC' } })).map((r) => r.webhookDeliveryId);

  it('deletes what is older than 90 days, incoming and outgoing, and keeps the rest', async () => {
    await row(91);
    await row(400, { direction: WebhookDirectionENUM.OUTBOUND });
    const kept = [await row(89), await row(0)];
    await service.prune();
    expect(await left()).toEqual(kept);
  });

  it('keeps a row whose run is still going, until the run has ended', async () => {
    const ended = [RunStatusENUM.SUCCEEDED, RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED];
    const going = Object.values(RunStatusENUM).filter((s) => !ended.includes(s));
    expect(going).toContain(RunStatusENUM.RUNNING);
    for (const status of ended) await row(200, { flowRunId: await runWith(status) });
    const kept: string[] = [];
    for (const [i, status] of going.entries()) kept.push(await row(199 - i, { flowRunId: await runWith(status) }));
    await service.prune();
    expect(await left()).toEqual(kept);
  });

  it('goes on in batches, also past rows that stay', async () => {
    const kept = [await row(300, { flowRunId: await runWith(RunStatusENUM.RUNNING) })];
    for (let i = 0; i < 5; i++) await row(200 - i);
    await service.prune(90, 2);
    expect(await left()).toEqual(kept);
    expect(lock.acquireOrRenew).toHaveBeenCalledTimes(3);
  });

  it('keeps a row that a claim renews at the same moment, and goes on behind it', async () => {
    const renewed = await row(300);
    for (let i = 0; i < 4; i++) await row(200 - i);
    const claim = ds.createQueryRunner();
    await claim.startTransaction();
    await claim.query('UPDATE "webhook_deliveries" SET "receivedAt" = now() WHERE "webhookDeliveryId" = $1', [renewed]);
    const pruning = service.prune(90, 2);
    // Until the deletion has chosen the row and waits for the claim.
    const waiting = () => ds.query<unknown[]>(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%DELETE FROM "webhook_deliveries"%'`);
    while ((await waiting()).length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    await claim.commitTransaction();
    await claim.release();
    expect(await pruning).toBe(4);
    expect(await left()).toEqual([renewed]);
  });

  it('stops when it has lost the lock to another server', async () => {
    for (let i = 0; i < 4; i++) await row(200 - i);
    lock.acquireOrRenew.mockResolvedValue(false);
    expect(await service.prune(90, 2)).toBe(2);
    expect(await left()).toHaveLength(2);
  });

  it('runs every day in the server', () => {
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, TriggersModule)).toContain(WebhookDeliveryPruneService);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the decorator is on the method
    expect(Reflect.getMetadata('SCHEDULE_CRON_OPTIONS', WebhookDeliveryPruneService.prototype.pruneCron)).toMatchObject({ name: 'webhook-delivery-prune', cronTime: CronExpression.EVERY_DAY_AT_4AM });
  });

  it('stops when another server has the lock, or Redis is away', async () => {
    const id = await row(200);
    lock.acquire.mockResolvedValueOnce(false);
    await service.pruneCron();
    lock.acquire.mockRejectedValueOnce(new Error('redis down'));
    await service.pruneCron();
    expect(await left()).toEqual([id]);
    await service.pruneCron();
    expect(await left()).toEqual([]);
  });
});
