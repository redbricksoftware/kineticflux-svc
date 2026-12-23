import { randomUUID } from 'node:crypto';
import type { FlowRunVertexResult } from '@kineticflux/shared-dto';
import { DataSource, type Repository } from 'typeorm';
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
    });
    await ds.query(`ANALYZE flow_run_vertex_results`);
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
});
