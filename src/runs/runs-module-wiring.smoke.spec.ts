import { Test } from '@nestjs/testing';

describe('RunsModule wiring — smoke', () => {
  it('boots inside AppModule and exposes the five route prefixes', async () => {
    process.env.DB_PASSWORD ??= 'mysecretpassword';
    process.env.REDIS_URL ??= 'redis://localhost:6379';
    process.env.JWT_ACCESS_SECRET ??= 'smoke-access';
    process.env.JWT_REFRESH_SECRET ??= 'smoke-refresh';

    // eslint-disable-next-line @typescript-eslint/no-require-imports -- AppModule must load AFTER env vars are set above; static import would resolve too early
    const { AppModule } = require('../app.module') as typeof import('../app.module');
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    const app = moduleRef.createNestApplication();
    await app.init();

    // Use Nest's adapter to get the Express instance. Express 5 exposes routes via the
    // public `router` property rather than the private `_router` used in Express 4.

    const expressApp = app.getHttpAdapter().getInstance();
    const stack: { route?: { path: string } }[] = expressApp.router?.stack ?? [];
    const paths = stack.map((layer) => layer.route?.path).filter((p): p is string => typeof p === 'string');

    expect(paths).toEqual(
      expect.arrayContaining([
        '/organizations/:orgId/flows/:flowId/runs',
        '/organizations/:orgId/flows/:flowId/vertices/:vertexId/runs',
        '/organizations/:orgId/runs/:flowRunId/rerun',
        '/organizations/:orgId/runs/:flowRunId',
        '/organizations/:orgId/runs',
      ]),
    );

    await app.close();
  }, 30000); // generous timeout for app boot + RBAC seed
});
