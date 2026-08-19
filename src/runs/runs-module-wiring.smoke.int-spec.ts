import { Test } from '@nestjs/testing';

/**
 * This is the AUTHORITATIVE DI gate: it compiles the real `AppModule`, so it
 * catches any unresolvable dependency anywhere in the graph — the failure mode
 * where one module injects a token it never registered and the whole
 * application refuses to instantiate.
 *
 * IT NEEDS THE INT TIER, and that is not incidental. `compile()` INSTANTIATES
 * providers and `app.init()` runs the lifecycle, so the four TypeORM
 * DataSources connect, ~21 ioredis clients open sockets and the RBAC seed runs.
 * Stubbing all of that to move it into the unit tier was tried and abandoned:
 * with the DataSources stubbed and ioredis/bullmq mocked the compile stalled
 * with only 21 of 59 modules initialized and no error surfaced. Live infra is
 * what makes this spec work.
 *
 * SO: A CONSTRUCTOR OR DI CHANGE IS NOT VERIFIED BY `npm test` ALONE. Run
 * `npm run test:int` (or at least
 * `npm run test:int -- --runTestsByPath src/runs/runs-module-wiring.smoke.int-spec.ts`)
 * after adding an `@Inject*` to any provider or controller.
 *
 * PARTIAL unit-tier cover exists in `src/app.module.di.spec.ts`, which reads
 * Nest's own metadata (`self:paramtypes` vs what `TypeOrmModule.forFeature`
 * registers) with no I/O. It catches the REPOSITORY-token subclass — the shape
 * of both incidents so far — across 55 modules in ~2s, and unlike this spec it
 * reports EVERY offender at once. That matters: when RES-SVC-12r broke
 * BudgetModule and TiersModule together, this spec named only BudgetModule,
 * because Nest resolves depth-first and throws on the first failure. Neither
 * gate subsumes the other — this one is broader (any token, real resolution),
 * that one is faster and exhaustive within its narrower scope.
 */
describe('RunsModule wiring — smoke', () => {
  it('boots inside AppModule and exposes the five route prefixes', async () => {
    process.env.DB_PASSWORD ??= 'mysecretpassword';
    process.env.REDIS_URL ??= 'redis://localhost:6379';
    process.env.JWT_ACCESS_SECRET ??= 'smoke-access';
    process.env.JWT_REFRESH_SECRET ??= 'smoke-refresh';

    // AppModule must load AFTER env vars are set above; a static import would resolve too early.
    const { AppModule } = await import('../app.module.js');
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    const app = moduleRef.createNestApplication();
    await app.init();

    // Use Nest's adapter to get the Express instance. Express 5 exposes routes via the
    // public `router` property rather than the private `_router` used in Express 4.

    const expressApp = app.getHttpAdapter().getInstance() as { router?: { stack: { route?: { path: string } }[] } };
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
