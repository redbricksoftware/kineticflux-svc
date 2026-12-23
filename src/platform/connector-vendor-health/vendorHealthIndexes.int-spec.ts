import { randomUUID } from 'node:crypto';
import type { FlowRunVertexResult } from '@kineticflux/shared-dto';
import { DataSource, type Repository } from 'typeorm';
import { AddVendorHealthIndexes1781350000000 } from '../../migrations/1781350000000-AddVendorHealthIndexes.js';
import { migrateDatabase } from '../../../test/helpers/migrateDatabase.js';
import { RecentVendorFailuresProbe } from './probes/recentVendorFailures.probe.js';
import { VendorBreakdownProbe } from './probes/vendorBreakdown.probe.js';

/** svc-080-04: the page asks every 30 seconds, and each time both queries read the whole month. */
describe('the queries of the vendor health (real DB)', () => {
  const database = `kfsvc_vendor_${randomUUID().replace(/-/g, '')}`.slice(0, 60);
  const options = { type: 'postgres' as const, host: process.env.DB_HOST, port: Number(process.env.DB_PORT ?? 5432), username: process.env.DB_USER, password: process.env.DB_PASSWORD };
  let adminDs: DataSource;
  let ds: DataSource;

  beforeAll(async () => {
    adminDs = await new DataSource({ ...options, database: 'postgres' }).initialize();
    await adminDs.query(`CREATE DATABASE "${database}"`);
    await migrateDatabase({ DB_NAME: database });
    ds = await new DataSource({ ...options, database }).initialize();
    // A month of steps, nine of ten our own, and few of the others failed.
    await ds.transaction(async (em) => {
      await em.query(`SET LOCAL session_replication_role = replica`); // without an organization and a run for them
      await em.query(`INSERT INTO flow_run_vertex_results ("organizationId", "flowRunId", "vertexId", "componentId", vendor, status, "eventSeq", "createdAt")
        SELECT uuidv7(), uuidv7(), 'v', 'c', CASE WHEN n % 10 = 0 THEN 'slack' ELSE 'core' END,
          (CASE WHEN n % 200 = 0 OR n % 10 = 1 THEN 'FAILED' ELSE 'BUILT' END)::vertex_result_status_enum, n, now() - n * interval '1 minute'
        FROM generate_series(1, 40000) n`);
      await em.query(`INSERT INTO flow_runs ("flowRunId", "organizationId", "flowId", status, "triggeredBy", "priorityTier", inputs, "flowSnapshot", "enqueuedAt")
        SELECT "flowRunId", "organizationId", uuidv7(), 'SUCCEEDED', 'API', 'DEFAULT', '{}', '{}', "createdAt" FROM flow_run_vertex_results`);
    });
    await ds.query(`ANALYZE flow_run_vertex_results, flow_runs`);
  }, 180_000);

  afterAll(async () => {
    await ds?.destroy();
    await adminDs?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await adminDs?.destroy();
  }, 60_000);

  interface Plan {
    'Node Type': string;
    'Actual Rows': number;
    'Actual Loops': number;
    'Relation Name'?: string;
    'Rows Removed by Filter'?: number;
    Plans?: Plan[];
  }
  /** How many rows of the table a probe reads. */
  const rowsRead = async (Probe: typeof VendorBreakdownProbe | typeof RecentVendorFailuresProbe): Promise<number> => {
    let read = 0;
    const walk = (p: Plan): void => {
      if (p['Relation Name']?.startsWith('flow_run_vertex_results')) read += (p['Actual Rows'] + (p['Rows Removed by Filter'] ?? 0)) * p['Actual Loops'];
      p.Plans?.forEach(walk);
    };
    const query = async (sql: string, params: unknown[]): Promise<unknown[]> => {
      const [row] = await ds.query<Array<{ 'QUERY PLAN': Array<{ Plan: Plan }> }>>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
      walk(row['QUERY PLAN'][0].Plan);
      return [];
    };
    await new Probe({ query } as unknown as Repository<FlowRunVertexResult>).probe();
    return read;
  };

  it('read only the vendor calls of the last day, and only the failures that they show', async () => {
    expect(await rowsRead(VendorBreakdownProbe)).toBe(143); // every tenth of 1439 minutes
    expect(await rowsRead(RecentVendorFailuresProbe)).toBe(50);
  });

  /** The indexes of the table and of its partitions: how many, and how many of them cannot be used. */
  const indexes = async (): Promise<{ made: number; invalid: number }> =>
    (
      await ds.query<Array<{ made: number; invalid: number }>>(
        `SELECT count(*)::int AS made, count(*) FILTER (WHERE NOT indisvalid)::int AS invalid FROM pg_index
          WHERE pg_get_indexdef(indexrelid) LIKE '%"createdAt") WHERE%vendor%' AND indrelid IN (SELECT 'flow_run_vertex_results'::regclass UNION SELECT inhrelid FROM pg_inherits WHERE inhparent = 'flow_run_vertex_results'::regclass)`,
      )
    )[0];
  const undone = async (): Promise<void> => {
    const queryRunner = ds.createQueryRunner();
    await new AddVendorHealthIndexes1781350000000().down(queryRunner);
    await queryRunner.release();
    await ds.query(`DELETE FROM migrations WHERE name = 'AddVendorHealthIndexes1781350000000'`);
    expect(await indexes()).toEqual({ made: 0, invalid: 0 });
  };

  it('are made while runs go on, and go on from where they were stopped (svc-969-03)', async () => {
    // Has its own at once; beside it there is the partition for everything else.
    await ds.query(`CREATE TABLE flow_run_vertex_results_y2040m01 PARTITION OF flow_run_vertex_results FOR VALUES FROM ('2040-01-01') TO ('2040-02-01')`);
    const all = await indexes();
    expect(all).toEqual({ made: 6, invalid: 0 });
    await undone();

    // The build waits for a run that writes, and is stopped there. Runs keep writing meanwhile.
    const [{ partition }] = await ds.query<Array<{ partition: string }>>(`SELECT tableoid::regclass::text AS partition FROM flow_run_vertex_results ORDER BY "createdAt" DESC LIMIT 1`);
    const other = ds.createQueryRunner();
    await other.query(`BEGIN`);
    await other.query(`UPDATE ${partition} SET "eventSeq" = "eventSeq" WHERE "vertexId" = 'v'`);
    const builder = ds.createQueryRunner();
    await builder.query(`SET statement_timeout = '1500ms'`);
    const stopped = expect(new AddVendorHealthIndexes1781350000000().up(builder)).rejects.toMatchObject({ code: '57014' });
    await new Promise((resolve) => setTimeout(resolve, 500));
    const writer = ds.createQueryRunner();
    await writer.query(`SET statement_timeout = '500ms'`);
    await writer.query(`UPDATE ${partition} SET "vertexId" = 'w' WHERE false`);
    await stopped;
    await other.query(`ROLLBACK`);
    for (const runner of [other, builder, writer]) {
      await runner.query(`RESET statement_timeout`);
      await runner.release();
    }
    expect((await indexes()).invalid).toBe(2); // that of the table, and the one that was cut short

    await migrateDatabase({ DB_NAME: database });
    expect(await indexes()).toEqual(all);
    await undone();
    await migrateDatabase({ DB_NAME: database });
    expect(await indexes()).toEqual(all);
  }, 120_000);
});
