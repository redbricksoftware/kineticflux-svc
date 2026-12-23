import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { LIST_ERRORS_SQL } from './runsQuery.service.js';

/** web-914-01. A temporary table takes the place of `flow_runs`, so nothing else is needed or touched. */
describe('the errors in the list of runs (real Postgres)', () => {
  const ORG = randomUUID();
  let ds: DataSource;

  beforeAll(async () => {
    ds = await new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: process.env.DB_NAME ?? 'kineticflux_svc_test',
      poolSize: 1,
    }).initialize();
    await ds.query(`CREATE TEMPORARY TABLE "flow_runs" ("flowRunId" uuid, "organizationId" uuid, "error" jsonb)`);
  });
  afterAll(() => ds?.destroy());

  const listed = async (error: unknown, organizationId = ORG): Promise<unknown> => {
    const flowRunId = randomUUID();
    await ds.query(`INSERT INTO "flow_runs" VALUES ($1, $2, $3::jsonb)`, [flowRunId, organizationId, error === undefined ? null : JSON.stringify(error)]);
    const rows: Array<{ flowRunId: string; error: unknown }> = await ds.query(LIST_ERRORS_SQL, [ORG, [flowRunId]]);
    return rows[0]?.error;
  };

  it('are short: no stack, one line of text, the step that failed', async () => {
    expect(await listed({ type: 'E', code: null, message: 'x'.repeat(1000), userMessage: 'u', stack: 's', details: { vertexId: 'v', componentType: 'c' } })).toEqual({
      type: 'E',
      message: 'x'.repeat(300),
      userMessage: 'u',
      details: { vertexId: 'v' },
    });
  });

  it('name the first things that are wrong with a flow', async () => {
    const details = [1, 2, 3, 4].map((n) => ({ code: 'MISSING_REQUIRED_INPUT', nodeId: `n${n}` }));
    expect(await listed({ type: 'ValidationError', message: 'm', details })).toEqual({ type: 'ValidationError', message: 'm', details: details.slice(0, 3) });
  });

  it('can be of any shape, and are those of the organization only', async () => {
    expect(await listed({ type: 'worker_lost', message: 'm' })).toEqual({ type: 'worker_lost', message: 'm' });
    expect(await listed(undefined)).toBeUndefined();
    expect(await listed('text')).toBeUndefined();
    expect(await listed({ type: 'E', message: 'm' }, randomUUID())).toBeUndefined();
  });
});
