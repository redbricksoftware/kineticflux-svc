import { AppModule } from '../../app.module.js';
import { pgPoolGuards } from './pgQueryDeadline.js';

interface PoolOptions {
  type?: string;
  name?: string;
  extra?: Record<string, unknown>;
}

/** Every options object handed to TypeOrmModule.forRoot() in the real AppModule. */
function poolOptions(): PoolOptions[] {
  const found: PoolOptions[] = [];
  const walk = (mod: unknown): void => {
    const { imports = [], providers = [] } = (mod ?? {}) as { imports?: unknown[]; providers?: Array<{ useValue?: PoolOptions }> };
    for (const p of providers) if (p?.useValue?.type === 'postgres') found.push(p.useValue);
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
