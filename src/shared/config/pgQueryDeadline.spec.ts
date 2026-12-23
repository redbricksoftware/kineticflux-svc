import { AppModule } from '../../app.module.js';
import { pgPoolGuards, statementTimeoutIn } from './pgQueryDeadline.js';

interface PoolOptions {
  type?: string;
  name?: string;
  extra?: Record<string, unknown>;
}

/** Every options object handed to TypeOrmModule.forRoot() or forRootAsync() in the real AppModule. */
function poolOptions(): PoolOptions[] {
  const found: PoolOptions[] = [];
  const walk = (mod: unknown): void => {
    const { imports = [], providers = [] } = (mod ?? {}) as { imports?: unknown[]; providers?: Array<{ provide?: unknown; useValue?: PoolOptions; useFactory?: () => PoolOptions }> };
    for (const p of providers) {
      const options = p?.provide === 'TypeOrmModuleOptions' ? (p.useValue ?? p.useFactory?.()) : p?.useValue;
      if (options?.type === 'postgres') found.push(options);
    }
    imports.forEach(walk);
  };
  (Reflect.getMetadata('imports', AppModule) as unknown[]).forEach(walk);
  return found;
}

describe('pgPoolGuards', () => {
  it('waits a little longer than the server does', () => {
    expect(pgPoolGuards(undefined, undefined)).toMatchObject({ keepAlive: true, query_timeout: 35_000 });
    expect(pgPoolGuards('60000', undefined)).toMatchObject({ query_timeout: 65_000 });
  });

  it('sets no limit where the server has none, unless one is named', () => {
    expect(pgPoolGuards('0', undefined)).toEqual({ keepAlive: true, keepAliveInitialDelayMillis: 10_000 });
    expect(pgPoolGuards('0', '20000')).toMatchObject({ query_timeout: 20_000 });
  });

  it('guards both pools the application works with', () => {
    const app = poolOptions().filter((o) => !o.name?.startsWith('health-'));
    expect(app.map((o) => o.name ?? 'default')).toEqual(['default', 'read']);
    for (const o of app) expect(o.extra).toMatchObject({ keepAlive: true, query_timeout: 35_000, Client: expect.any(Function) as unknown });
  });
});

describe('statementTimeoutIn', () => {
  it.each<[string, unknown[] | undefined, ReturnType<typeof statementTimeoutIn>]>([
    ['SELECT 1', undefined, undefined],
    ['SET statement_timeout = 0', undefined, { ms: 0, local: false }],
    ['set local statement_timeout to 60000', undefined, { ms: 60_000, local: true }],
    [`SET SESSION statement_timeout TO '2min'`, undefined, { ms: 120_000, local: false }],
    [`SET LOCAL statement_timeout = '1.5 s'`, undefined, { ms: 1_500, local: true }],
    ['SET statement_timeout TO DEFAULT', undefined, { ms: undefined, local: false }],
    ['RESET statement_timeout', undefined, { ms: undefined, local: false }],
    [`SELECT set_config('statement_timeout', '1h', false)`, undefined, { ms: 3_600_000, local: false }],
    [`SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)`, ['1s', '15000ms'], { ms: 15_000, local: true }],
    [`SELECT set_config('statement_timeout', $1, true)`, [0], { ms: 0, local: true }],
    // Not understood: the limit in force stays.
    [`SELECT set_config('statement_timeout', $1, true)`, undefined, undefined],
    [`SELECT current_setting('statement_timeout')`, undefined, undefined],
    ['SET lock_timeout = 0', undefined, undefined],
  ])('%s', (sql, values, expected) => {
    expect(statementTimeoutIn(sql, values)).toEqual(expected);
  });
});
