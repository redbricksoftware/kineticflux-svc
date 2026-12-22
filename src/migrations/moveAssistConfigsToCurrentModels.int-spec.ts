/**
 * Runs the real migration against the three Assist config tables, on a scratch
 * Postgres. Each row's id is its own expected outcome, so a wrong move names itself.
 */
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { DataSource } from 'typeorm';
import { MoveAssistConfigsToCurrentModels1781220000000 } from './1781220000000-MoveAssistConfigsToCurrentModels.js';

const TABLES = ['assist_platform_configs', 'assist_org_configs', 'assist_user_configs'];

const CASES: Array<[provider: string, before: string, after: string]> = [
  ['ANTHROPIC', 'claude-opus-4-8', 'claude-opus-5-6'],
  ['ANTHROPIC', 'claude-opus-4-1-20250805', 'claude-opus-5-6'],
  ['ANTHROPIC', 'claude-sonnet-5', 'claude-sonnet-5-6'],
  ['ANTHROPIC', 'claude-3-5-sonnet-20241022', 'claude-sonnet-5-6'],
  ['ANTHROPIC', 'claude-haiku-4-5-20251001', 'claude-haiku-5-5'],
  ['ANTHROPIC', 'claude-fable-5', 'claude-fable-5-2'],
  ['ANTHROPIC', 'claude-haiku-5-5', 'claude-haiku-5-5'],
  ['ANTHROPIC', 'something-else', 'claude-opus-5-6'],
  ['OPENAI', 'gpt-5', 'gpt-6.2-sol'],
  ['OPENAI', 'gpt-5.5', 'gpt-6.2-sol'],
  ['OPENAI', 'o3', 'gpt-6.2-sol'],
  ['OPENAI', 'gpt-5-mini', 'gpt-6.1-terra'],
  ['OPENAI', 'o4-mini', 'gpt-6.1-terra'],
  ['OPENAI', 'gpt-5-nano', 'gpt-6-luna'],
  ['OPENAI', 'gpt-4.1', 'gpt-6-luna'],
  ['OPENAI', 'gpt-4o-mini', 'gpt-6-luna'],
  ['OPENAI', 'gpt-6.3-astra', 'gpt-6.3-astra'],
  ['OPENAI', 'chatgpt-4o-latest', 'gpt-6.2-sol'],
  ['OPENAI', 'codex-mini-latest', 'gpt-6.2-sol'],
  ['OLLAMA', 'gpt-4o', 'gpt-4o'],
  ['OLLAMA', 'my-claude-opus', 'my-claude-opus'],
  ['OLLAMA', 'something-else', 'something-else'],
];

describe('MoveAssistConfigsToCurrentModels1781220000000 (real Postgres)', () => {
  let container: StartedTestContainer;
  let ds: DataSource;

  beforeAll(async () => {
    container = await new GenericContainer('postgres:18-alpine')
      .withEnvironment({ POSTGRES_USER: 'kf', POSTGRES_PASSWORD: 'kf', POSTGRES_DB: 'mig_test' })
      .withExposedPorts(5432)
      // The image starts Postgres twice; only the second start keeps running.
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2).withStartupTimeout(60_000))
      .start();
    ds = new DataSource({ type: 'postgres', host: container.getHost(), port: container.getMappedPort(5432), username: 'kf', password: 'kf', database: 'mig_test' });
    await ds.initialize();
    await ds.query(`CREATE TYPE assist_provider_enum AS ENUM ('ANTHROPIC', 'OLLAMA', 'OPENAI')`);
    for (const table of TABLES) {
      await ds.query(`CREATE TABLE ${table} (expected text, provider assist_provider_enum NOT NULL, "modelId" text NOT NULL)`);
      for (const [provider, before, after] of CASES) await ds.query(`INSERT INTO ${table} VALUES ($1, $2, $3)`, [after, provider, before]);
    }
    const runner = ds.createQueryRunner();
    await new MoveAssistConfigsToCurrentModels1781220000000().up(runner);
    await runner.release();
  });

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
    await container?.stop();
  });

  it.each(TABLES)('moves every model Assist does not offer in %s and leaves everything else', async (table) => {
    expect(await ds.query(`SELECT expected, "modelId" FROM ${table} WHERE expected <> "modelId"`)).toEqual([]);
    expect(await ds.query(`SELECT count(*)::int AS n FROM ${table}`)).toEqual([{ n: CASES.length }]);
  });
});
