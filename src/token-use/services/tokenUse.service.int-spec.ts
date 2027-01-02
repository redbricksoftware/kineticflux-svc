import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import { migrateDatabase } from '../../../test/helpers/migrateDatabase.js';
import type { PricingCacheService } from '../../cost/pricing-cache.service.js';
import { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import type { DroppedLlmUsageService } from '../../flowRunVertexResults/services/droppedLlmUsage.service.js';
import { CreateTokenUse1781600000000 } from '../../migrations/1781600000000-CreateTokenUse.js';
import { RunEventsConsumerService } from '../../runEvents/services/runEventsConsumer.service.js';
import type { StepTraceFlushService } from '../../runEvents/services/stepTraceFlush.service.js';
import { TokenUseCounted, TokenUseDay } from '../entities/tokenUse.entity.js';
import { TokenUseService, useOfStep } from './tokenUse.service.js';

/** With the schema of svc, in a database of its own. */
describe('token use (real DB)', () => {
  const database = `kfsvc_tokenuse_${randomUUID().replace(/-/g, '')}`.slice(0, 60);
  const at = { type: 'postgres', host: process.env.DB_HOST, port: Number(process.env.DB_PORT ?? 5432), username: process.env.DB_USER, password: process.env.DB_PASSWORD } as const;
  let adminDs: DataSource;
  let ds: DataSource;
  let service: TokenUseService;

  beforeAll(async () => {
    adminDs = await new DataSource({ ...at, database: 'postgres' }).initialize();
    await adminDs.query(`CREATE DATABASE "${database}"`);
    await migrateDatabase({ DB_NAME: database });
    ds = await new DataSource({ ...at, database, entities: [TokenUseDay, TokenUseCounted], extra: { max: 20 } }).initialize();
    service = new TokenUseService(ds.getRepository(TokenUseCounted), ds.getRepository(TokenUseDay), { lookup: () => null } as unknown as PricingCacheService);
  }, 180_000);
  afterAll(async () => {
    await ds?.destroy();
    await adminDs?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await adminDs?.destroy();
  }, 60_000);

  const use = (over: object = {}) => useOfStep({ provider: 'anthropic', model: 'm', inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheCreationTokens: 4, ...over });
  const rowsOf = async (org: string, from = '2000-01-01', to = '2999-12-31') => (await service.read(org, from, to)).rows.map((r) => [r.day, r.vendor, r.model, r.inputTokens, r.outputTokens, r.cacheReadTokens, r.cacheWriteTokens, r.calls].join(' '));
  const DAY = '2026-08-01T12:00:00Z';

  it('counts a repeated message once, and a message of another organization with the same key for itself', async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    for (const org of [a, a, b]) await service.count(org, 'k', DAY, [use()]);
    await service.count(a, 'k2', DAY, [use()]);
    expect(await rowsOf(a)).toEqual(['2026-08-01 anthropic m 2 4 6 8 2']);
    expect(await rowsOf(b)).toEqual(['2026-08-01 anthropic m 1 2 3 4 1']);
  });

  it('two at once: of the same message one counts, and different ones neither get lost nor block each other', async () => {
    const org = randomUUID();
    const both = (i: number) => [use({ model: i % 2 ? 'x' : 'y' }), use({ model: i % 2 ? 'y' : 'x' })];
    await Promise.all(Array.from({ length: 200 }, (_, i) => service.count(org, `k${i % 100}`, DAY, both(i))));
    expect(await rowsOf(org)).toEqual(['2026-08-01 anthropic x 100 200 300 400 100', '2026-08-01 anthropic y 100 200 300 400 100']);
  });

  it('a second delivery waits for the first, and counts when the first is rolled back', async () => {
    const org = randomUUID();
    const first = ds.createQueryRunner();
    await first.startTransaction();
    await first.query(`INSERT INTO "token_use_counted" ("key") VALUES (sha256(convert_to($1, 'UTF8')))`, [`${org}:k`]);
    let over = false;
    const second = service.count(org, 'k', DAY, [use()]).then(() => (over = true));
    await new Promise((r) => setTimeout(r, 300));
    expect(over).toBe(false);
    await first.rollbackTransaction();
    await first.release();
    await second;
    expect(await rowsOf(org)).toHaveLength(1);
  });

  it('leaves no key behind when the totals cannot be written, so the next delivery counts', async () => {
    const org = randomUUID();
    await ds.query(`ALTER TABLE "token_use_days" ADD CONSTRAINT "broken" CHECK ("organizationId" <> '${org}')`);
    await expect(service.count(org, 'k', DAY, [use()])).rejects.toThrow('broken');
    await ds.query(`ALTER TABLE "token_use_days" DROP CONSTRAINT "broken"`);
    await service.count(org, 'k', DAY, [use()]);
    expect(await rowsOf(org)).toHaveLength(1);
  });

  it('puts a call on its day in UTC, whatever the time zone of the session', async () => {
    const org = randomUUID();
    await service.count(org, 'a', '2026-07-31T23:59:59.999Z', [use()]);
    await service.count(org, 'b', '2026-08-01T00:00:00.000Z', [use()]);
    await service.count(org, 'c', '2026-08-01T01:30:00+02:00', [use()]);
    expect(await rowsOf(org)).toEqual(['2026-07-31 anthropic m 2 4 6 8 2', '2026-08-01 anthropic m 1 2 3 4 1']);
    expect(await rowsOf(org, '2026-08-01', '2026-08-01')).toHaveLength(1);
  });

  it('keeps large numbers exact', async () => {
    const org = randomUUID();
    const most = Number.MAX_SAFE_INTEGER;
    await service.count(org, 'a', DAY, [use({ inputTokens: most }), use({ inputTokens: most })]);
    await service.count(org, 'b', DAY, [use({ inputTokens: 2 })]);
    expect((await service.read(org, '2026-08-01', '2026-08-01')).totals.inputTokens).toBe((BigInt(most) * 2n + 2n).toString());
  });

  it('forgets only old keys', async () => {
    const org = randomUUID();
    await service.count(org, 'old', DAY, [use()]);
    await service.count(org, 'new', DAY, [use()]);
    await ds.query(`UPDATE "token_use_counted" SET "countedAt" = now() - interval '91 days' WHERE "key" = sha256(convert_to($1, 'UTF8'))`, [`${org}:old`]);
    await service.forgetCounted();
    for (const key of ['old', 'new']) await service.count(org, key, DAY, [use()]);
    expect(await rowsOf(org)).toEqual(['2026-08-01 anthropic m 3 6 9 12 3']);
  });

  describe('through the consumer of the run events', () => {
    const consumerOf = (organizationId: string, upsertFromEvent: () => Promise<boolean> = () => Promise.resolve(true)) => {
      const multi = { xadd: () => multi, xack: () => multi, exec: () => Promise.resolve([]) };
      const redis = { call: () => Promise.resolve(1), xack: () => Promise.resolve(1), multi: () => multi };
      const addBulk = jest.fn().mockResolvedValue([]);
      const snapshot = { getOrganizationId: () => Promise.resolve(organizationId), getFlowId: () => Promise.resolve(null) };
      const consumer = new RunEventsConsumerService(
        redis as unknown as Redis,
        { upsertFromEvent, getSnapshotCache: () => snapshot } as unknown as FlowRunVertexResultService,
        { lookup: () => null } as unknown as PricingCacheService,
        {} as StepTraceFlushService,
        { insertMany: () => Promise.resolve(0) } as unknown as DroppedLlmUsageService,
        { addBulk } as unknown as Queue,
        service,
      );
      return { consumer, addBulk, deadLetter: (id: string, fields: string[]) => (consumer as unknown as { deadLetter(id: string, fields: string[]): Promise<void> }).deadLetter(id, fields) };
    };
    const entry = (over: object = {}) => [
      'event',
      JSON.stringify({
        type: 'vertex-built',
        runId: randomUUID(),
        vertexId: 'v',
        ts: DAY,
        usage: [
          { provider: 'openai', model: 'embed', inputTokens: 5, outputTokens: 0 },
          { provider: 'anthropic', model: 'chat', inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheCreationTokens: 4 },
        ],
        ...over,
      }),
    ];
    const EXPECTED = ['2026-08-01 anthropic chat 1 2 3 4 1', '2026-08-01 openai embed 5 0 0 0 1'];
    beforeEach(() => void ['warn', 'error', 'log'].forEach((level) => jest.spyOn(Logger.prototype, level as 'warn').mockImplementation(() => undefined)));
    afterEach(() => {
      jest.restoreAllMocks();
      delete process.env.COST_TRACKING_ENABLED;
    });

    it('an entry that comes again, under its own id or written twice by the runner, counts once', async () => {
      const org = randomUUID();
      const { consumer } = consumerOf(org);
      const fields = entry();
      for (const id of ['100-0', '100-0']) await consumer.processEntry(id, fields);
      expect(await rowsOf(org)).toEqual(EXPECTED);

      const named = [...entry(), 'id', randomUUID()];
      for (const id of ['200-0', '201-0']) await consumer.processEntry(id, named);
      expect((await service.read(org, '2026-08-01', '2026-08-01')).totals.calls).toBe('4');
    });

    it('counts what is in no row: a step that cannot be written, once with its dead letter and when that is put back', async () => {
      const org = randomUUID();
      let works = false;
      const { consumer, deadLetter } = consumerOf(org, () => (works ? Promise.resolve(true) : Promise.reject(new Error('no row'))));
      const fields = entry();
      await consumer.processEntry('100-0', fields);
      expect(await rowsOf(org)).toEqual([]);
      await deadLetter('100-0', fields);
      expect(await rowsOf(org)).toEqual(EXPECTED);
      works = true;
      await consumer.processEntry('900-0', [...fields, 'origStreamId', '100-0']);
      expect(await rowsOf(org)).toEqual(EXPECTED);
    });

    it('counts with cost tracking off, when nothing goes to token-svc', async () => {
      process.env.COST_TRACKING_ENABLED = 'false';
      const org = randomUUID();
      const { consumer, addBulk } = consumerOf(org);
      await consumer.processEntry('100-0', entry());
      expect(addBulk).not.toHaveBeenCalled();
      expect(await rowsOf(org)).toEqual(EXPECTED);
    });

    it('counts calls that came without a model, and nothing of events that do not end a step', async () => {
      const org = randomUUID();
      const { consumer } = consumerOf(org);
      await consumer.processEntry('100-0', entry({ usage: undefined, droppedUsage: [{ inputTokens: 7, outputTokens: 1 }] }));
      await consumer.processEntry('101-0', entry({ type: 'vertex-started' }));
      expect(await rowsOf(org)).toEqual(['2026-08-01 unknown unknown 7 1 0 0 1']);
    });
  });

  it('the migration fills the totals from what is stored, and an event that is in them does not count again', async () => {
    const migration = new CreateTokenUse1781600000000();
    const org = randomUUID();
    const run = randomUUID();
    const q = ds.createQueryRunner();
    await q.query(`SET session_replication_role = replica`); // the rows stand alone here, without run, conversation and flow
    await q.query(`SET TIME ZONE 'America/Los_Angeles'`);
    await migration.down(q);
    const step = (vertex: string, source: string | null, tier: string | null, vendor: string | null, model: string | null, tokens: number, records: number, seqs: string) =>
      q.query(
        `INSERT INTO "flow_run_vertex_results" ("organizationId", "flowRunId", "vertexId", "componentId", "status", "eventSeq", "providerSource", "tierKey", "providerSlug", "modelSlug", "inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens", "recordCount", "appliedEventSeqs", "usageOccurredAt")
         VALUES ($1, $2, $3, 'c', 'BUILT', 1, $4, $5, $6, $7, $8, $8, $8, $8, $9, $10, '2026-08-01T23:30:00Z')`,
        [org, run, vertex, source, tier, vendor, model, tokens, records, seqs],
      );
    await step('a', 'BYO', null, 'gemini', 'gemini-4', 10, 1, '{500}');
    await step('b', 'BYO', null, 'gemini', 'gemini-4', 1, 2, '{600,700}');
    await step('c', 'KF_TIER', 'FOCUS', 'openai', 'gpt-6-luna', 2, 1, '{800}');
    await step('d', null, null, null, null, 3, 2, '{900}');
    await step('e', 'BYO', null, 'deepgram', 'nova', 0, 1, '{950}');
    await q.query(
      `INSERT INTO "dropped_llm_usage_records" ("organizationId", "flowRunId", "vertexId", "reason", "inputTokens", "outputTokens", "occurredAt", "source") VALUES ($1, $2, 'f', 'r', 4, 0, '2026-08-01T00:00:00Z', 'RUNNER_DROP'), ($1, $2, 'g', 'r', 99, 0, '2026-08-01T00:00:00Z', 'TOKEN_SVC_REJECT')`,
      [org, run],
    );
    await q.query(
      `INSERT INTO "assist_messages" ("conversationId", "organizationId", "role", "blocks", "inputTokens", "outputTokens", "cacheReadTokens", "modelId", "createdAt") VALUES (gen_random_uuid(), $1, 'ASSISTANT', '[]', 5, 6, 7, 'claude-sonnet-5-6', '2026-08-02T00:00:00Z'), (gen_random_uuid(), $1, 'USER', '[]', NULL, NULL, NULL, NULL, '2026-08-02T00:00:00Z')`,
      [org],
    );
    await q.query(`INSERT INTO "flow_diagnoses" ("organizationId", "flowId", "flowRunId", "errorSignature", "model", "inputTokens", "outputTokens", "createdDate") VALUES ($1, gen_random_uuid(), $2, 's', 'gpt-6-luna', 8, 9, '2026-08-02T00:00:00Z')`, [
      org,
      run,
    ]);
    await migration.up(q);
    await q.query(`RESET session_replication_role; RESET TIME ZONE`);
    await q.release();

    const filled = ['2026-08-01 google gemini-4 11 11 11 11 3', '2026-08-01 kf-tier FOCUS 2 2 2 2 1', '2026-08-01 unknown unknown 7 3 3 3 3', '2026-08-02 anthropic claude-sonnet-5-6 5 6 7 0 1', '2026-08-02 openai gpt-6-luna 8 9 0 0 1'];
    expect(await rowsOf(org)).toEqual(filled);
    await service.count(org, `${run}:b:700`, DAY, [use()]);
    expect(await rowsOf(org)).toEqual(filled);
    await service.count(org, `${run}:b:701`, DAY, [use()]);
    expect(await rowsOf(org)).toHaveLength(6);
  });
});
