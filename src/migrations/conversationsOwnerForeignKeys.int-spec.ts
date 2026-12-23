import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { migrateDatabase } from '../../test/helpers/migrateDatabase.js';
import { runMigrations } from '../db/runMigrations.js';
import { AddConversationsOwnerForeignKeys1781490000000 } from './1781490000000-AddConversationsOwnerForeignKeys.js';
import { DeleteOrphanedConversations1781510000000 } from './1781510000000-DeleteOrphanedConversations.js';

/** svc-066-04: a chat goes with its flow and its organization. In a database of its own. */
describe('the owners of conversations (real DB)', () => {
  const database = `kfsvc_convo_${randomUUID().replace(/-/g, '')}`.slice(0, 60);
  const at = { type: 'postgres', host: process.env.DB_HOST, port: Number(process.env.DB_PORT ?? 5432), username: process.env.DB_USER, password: process.env.DB_PASSWORD } as const;
  const migrations = [AddConversationsOwnerForeignKeys1781490000000, DeleteOrphanedConversations1781510000000];
  let adminDs: DataSource;
  let ds: DataSource;
  let organizationId: string;

  const connect = () => new DataSource({ ...at, database, migrations, extra: { max: 2 } }).initialize();
  const one = async <T>(sql: string, values: unknown[] = []): Promise<T> => (await ds.query<Array<{ x: T }>>(sql, values))[0]?.x;
  const newOrganization = () => one<string>(`INSERT INTO organizations (name, slug) VALUES ('chats', $1) RETURNING "organizationId" AS x`, [randomUUID()]);
  const newFlow = (deletedDate: string | null = null) => one<string>(`INSERT INTO flows ("organizationId", name, "deletedDate") VALUES ($1, 'chats', $2) RETURNING "flowId" AS x`, [organizationId, deletedDate]);
  /** `count` chats with two messages each. The id of the last one. */
  const chat = async (flowId: string, org = organizationId, count = 1): Promise<string> => {
    const id = await one<string>(
      `WITH c AS (INSERT INTO conversations ("organizationId", "flowId", "sessionId", "channelKind")
         SELECT $1, $2, gen_random_uuid()::text, enum_first(NULL::channel_kind_enum) FROM generate_series(1, $3) RETURNING "conversationId", "organizationId"),
       m AS (INSERT INTO conversation_messages ("organizationId", "conversationId", seq, role, text)
         SELECT "organizationId", "conversationId", seq, enum_first(NULL::conversation_role_enum), 'hi' FROM c, generate_series(1, 2) seq)
       SELECT max("conversationId"::text) AS x FROM c`,
      [org, flowId, count],
    );
    return id;
  };
  const chats = async () => (await ds.query<Array<{ id: string }>>(`SELECT "conversationId" AS id FROM conversations`)).map((row) => row.id).sort();
  const messages = () => one<number>(`SELECT count(*)::int AS x FROM conversation_messages`);
  const confirmed = async () => (await ds.query<Array<{ ok: boolean }>>(`SELECT convalidated AS ok FROM pg_constraint WHERE conname IN ('fk_conversations_flow', 'fk_conversations_organization')`)).map((row) => row.ok);

  beforeAll(async () => {
    adminDs = await new DataSource({ ...at, database: 'postgres' }).initialize();
    await adminDs.query(`CREATE DATABASE "${database}"`);
    await migrateDatabase({ DB_NAME: database });
    ds = await connect();
    organizationId = await newOrganization();
  }, 180_000);
  afterAll(async () => {
    await ds?.destroy();
    await adminDs?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await adminDs?.destroy();
  }, 60_000);

  /** As before both migrations: nothing keeps a chat from outliving its flow. */
  beforeEach(async () => {
    const queryRunner = ds.createQueryRunner();
    for (const Migration of [...migrations].reverse()) await new Migration().down(queryRunner);
    await queryRunner.release();
    await ds.query(`DELETE FROM migrations WHERE name = ANY($1)`, [migrations.map((m) => m.name)]);
    await ds.query('DELETE FROM conversations');
  });

  it('deletes the chats whose flow or organization no longer exists, and nothing else', async () => {
    const live = await chat(await newFlow());
    const inBin = await chat(await newFlow('2026-01-01'));
    await chat(randomUUID());
    await chat(await newFlow(), randomUUID());
    await chat(randomUUID(), randomUUID());
    // The chats with the assistant are in tables of their own. One about the whole organization has no flow.
    const userId = await one<string>(`INSERT INTO users ("emailOrUserName", name) VALUES ($1, 'x') RETURNING "userId" AS x`, [`${randomUUID()}@example.invalid`]);
    await ds.query(`INSERT INTO assist_conversations ("organizationId", "createdByUserId", "flowId") VALUES ($1, $2, NULL)`, [organizationId, userId]);
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

    expect(await runMigrations(ds)).toBe(2);

    expect(await chats()).toEqual([live, inBin].sort());
    expect(await messages()).toBe(4);
    expect(await one(`SELECT count(*)::int AS x FROM assist_conversations`)).toBe(1);
    expect(log.mock.calls.map(([text]) => String(text))).toContain('Deleted 3 conversations whose flow or organization no longer exists.');
    expect(await confirmed()).toEqual([true, true]);
    log.mockRestore();
  });

  it('from then on a chat goes with its flow or its organization, and there is none without them', async () => {
    await runMigrations(ds);
    const [kept, gone] = [await newFlow(), await newFlow()];
    const live = await chat(kept);
    await chat(gone);
    await ds.query(`UPDATE flows SET "deletedDate" = now() WHERE "flowId" = $1`, [kept]);
    await ds.query(`DELETE FROM flows WHERE "flowId" = $1`, [gone]);
    expect(await chats()).toEqual([live]);
    expect(await messages()).toBe(2);
    await expect(chat(gone)).rejects.toMatchObject({ code: '23503', constraint: 'fk_conversations_flow' });
    await expect(chat(kept, randomUUID())).rejects.toMatchObject({ code: '23503', constraint: 'fk_conversations_organization' });
  });

  it('cut off in the middle, the next run deletes the rest', async () => {
    const live = await chat(await newFlow(), organizationId, 10_000);
    await chat(randomUUID(), organizationId, 30_000);
    const cut = await connect();
    const running = runMigrations(cut).then(
      () => 'done',
      () => 'cut off',
    );
    const orphans = () => one<number>(`SELECT count(*)::int AS x FROM conversations c WHERE NOT EXISTS (SELECT 1 FROM flows f WHERE f."flowId" = c."flowId")`);
    while ((await orphans()) === 30_000) await new Promise((resolve) => setTimeout(resolve, 5));
    await ds.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND query LIKE 'WITH step%'`);
    expect(await running).toBe('cut off');
    await cut.destroy();
    expect(await orphans()).toBeGreaterThan(0);

    await runMigrations(ds);
    expect(await orphans()).toBe(0);
    expect(await chats()).toHaveLength(10_000);
    expect(await chats()).toContain(live);
    expect(await confirmed()).toEqual([true, true]);
  }, 120_000);
});
