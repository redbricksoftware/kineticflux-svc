import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { LIST_ERRORS_SQL, type ListedError, shortErrorOf } from './listErrors.js';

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
    const rows: Array<{ flowRunId: string; error: ListedError }> = await ds.query(LIST_ERRORS_SQL, [ORG, [flowRunId]]);
    return rows[0] && shortErrorOf(rows[0].error);
  };

  it('are short: no stack, one line of text, the step that failed', async () => {
    expect(await listed({ type: 'E', code: null, message: 'not found '.repeat(100), userMessage: 'u', stack: 's', details: { vertexId: 'v', componentType: 'c' } })).toEqual({
      type: 'E',
      message: 'not found '.repeat(30),
      userMessage: 'u',
      details: { vertexId: 'v' },
    });
  });

  it.each([
    ['where the shown text ends', 290],
    ['where the text that is read ends', 7990],
  ])('show no part of a credential %s (svc-953-01)', async (_where, at) => {
    const key = `ghp_${'aB3dE6gH9k'.repeat(4).slice(0, 36)}`;
    const message = `${'word '.repeat(at / 5)}${key} was refused`;
    for (const field of ['message', 'userMessage']) expect(JSON.stringify(await listed({ type: 'E', [field]: message }))).not.toContain('ghp_');
    // What was before it is so short once it is cleaned that the end of what is read would be shown.
    expect(JSON.stringify(await listed({ type: 'E', message: `${`sk_live_${'aB3dE6gH9k'.repeat(792)}`} ${'word '.repeat(12)}${key}` }))).not.toContain('ghp_');
  });

  it('are small, whatever is stored', async () => {
    const long = 'x'.repeat(100_000);
    const error = await listed({ type: long, code: long, message: long, userMessage: long, details: [{ code: 'A', value: long }, { code: 'B' }] });
    expect(JSON.stringify(error).length).toBeLessThan(1000);
    expect(error).toMatchObject({ details: [{ code: 'B' }] });
    expect(JSON.stringify(await listed({ type: 'E', message: 'm', details: { vertexId: long } })).length).toBeLessThan(1000);
  });

  it('are read from older runs too', async () => {
    expect(await listed({ errorType: 'timeout', errorMessage: 'm' })).toEqual({ type: 'timeout', message: 'm' });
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
