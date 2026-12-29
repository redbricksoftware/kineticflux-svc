/**
 * Builds the Nest app the way `src/main.ts` does.
 *
 * `createNestApplication()` on its own gives a DIFFERENT application from the
 * one production runs: no global exception filter, no validation pipe, no
 * rawBody capture. That is fatal for a chaos tier, because the behaviours it
 * asserts live almost entirely in the global pipeline —
 *
 *  - `GlobalExceptionFilter` is what turns an infra failure into
 *    `503 DB_UNAVAILABLE` + `Retry-After` (RES-SVC-5) and what reads
 *    `retryAfterSeconds` off any exception that offers one. Without it, Nest's
 *    default filter answers a bare 503 with no header and the assertion fails
 *    for a reason that has nothing to do with the outage.
 *  - `captureRawBody` is what lets `InternalRunnerGuard` verify the v2 HMAC
 *    body binding. Without it, every signed internal call 401s and a test
 *    expecting a 503 fails against the wrong layer.
 *
 * Only the request-path pieces are mirrored. CORS, Swagger, `trust proxy`,
 * OTEL and shutdown hooks are deliberately left out: none of them affects what
 * these specs assert, and each would drag more of `main.ts`'s env surface in.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import type { TestingModule } from '@nestjs/testing';
import express from 'express';
import { Redis } from 'ioredis';

/**
 * Closes the app, but never waits on it forever.
 *
 * `INestApplication.close()` runs every `OnApplicationShutdown` /
 * `OnModuleDestroy` hook, and svc has 28 of them — several of which talk to
 * Redis (`quit()`, releasing the health-poller leader lock, draining the
 * run-events consumer). With Redis unreachable those awaits inherit the same
 * never-settling behaviour as the boot-time ones, so a chaos spec that ends with
 * Redis down would otherwise die in `afterAll` at the jest hook timeout — five
 * minutes of nothing, with the test results thrown away and the containers left
 * to Ryuk.
 *
 * (Fixed since for a pod SIGTERM'd during a Redis outage: SHUTDOWN-DRAIN-HANG,
 * pinned by `redis-killed-under-load`. The race stays as a backstop.)
 *
 * Bounded and best-effort: the process is about to exit and the containers are
 * removed by the caller's `finally` regardless.
 */
export async function closeChaosApp(app: INestApplication | undefined, timeoutMs = 15_000): Promise<void> {
  if (!app) return;
  await Promise.race([app.close().catch(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))]);
}

/** A lifecycle hook, identified by the class that declares it. */
export type BootBlocker = [ctor: abstract new (...args: never[]) => object, hook: 'onModuleInit' | 'onApplicationBootstrap'];

/**
 * Replaces ONE lifecycle hook on an already-instantiated provider with a no-op,
 * leaving the rest of the object real.
 *
 * Used only to step past a KNOWN, separately-pinned svc defect — a hook that
 * awaits an unbounded Redis operation and so never lets `app.init()` return.
 * Without it, a scenario that wants to assert post-boot behaviour under a Redis
 * outage cannot get an app at all.
 *
 * Surgical on purpose. `TestingModuleBuilder.overrideProvider(X).useValue({...})`
 * replaces the WHOLE provider, and the first attempt at that broke an unrelated
 * consumer (`SqsPollProvider.onModuleInit` calls
 * `scheduler.registerPollFunction`, which a hook-only stub does not have). This
 * touches one method and nothing else.
 *
 * THROWS if a named class has no live instance or no such hook — a rename must
 * fail loudly, not silently turn this into a no-op and leave the scenario
 * quietly asserting nothing.
 */
export function neutralizeBootBlockers(moduleRef: TestingModule, blockers: BootBlocker[]): void {
  type W = Map<unknown, { instance?: object }>;
  const container = (moduleRef as unknown as { container: { getModules(): Map<unknown, { providers: W }> } }).container;

  for (const [ctor, hook] of blockers) {
    let patched = false;
    for (const [, mod] of container.getModules()) {
      for (const [, wrapper] of mod.providers) {
        const inst = wrapper.instance;
        if (!inst || !(inst instanceof ctor)) continue;
        const target = inst as unknown as Record<string, unknown>;
        if (typeof target[hook] !== 'function') {
          throw new Error(`neutralizeBootBlockers: ${ctor.name} has no ${hook} — the defect this steps past has changed shape; re-check the GAP test.`);
        }
        target[hook] = (): Promise<void> => Promise.resolve();
        patched = true;
      }
    }
    if (!patched) throw new Error(`neutralizeBootBlockers: no live instance of ${ctor.name} — renamed or no longer provided; re-check the GAP test.`);
  }
}

export async function createChaosApp(moduleRef: TestingModule): Promise<INestApplication> {
  // `bodyParser: false` so the explicit express.json below — the one carrying
  // the `verify` hook — is the only JSON parser on the stack, exactly as
  // main.ts arranges it.
  const app = moduleRef.createNestApplication({ bodyParser: false });

  const captureRawBody = (req: IncomingMessage & { rawBody?: Buffer }, _res: ServerResponse, buf: Buffer): void => {
    req.rawBody = Buffer.from(buf);
  };
  app.use(express.json({ verify: captureRawBody }));

  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  const { GlobalExceptionFilter } = await import('../../../src/exception.filter.js');
  app.useGlobalFilters(new GlobalExceptionFilter());

  // listen(0), not init(): several scenarios assert that the HTTP port gets
  // BOUND at all, which is the concrete symptom of the RES-SVC-2 boot hang —
  // `init()` alone would not catch it.
  await app.listen(0);
  return app;
}

/** The ports that the app's own Redis clients go to. One with a URL of its own went to the developer's Redis. (svc-022-03) */
export function redisPortsOf(app: INestApplication): number[] {
  const clients = new Set<Pick<Redis, 'options'>>();
  for (const module of app.get(ModulesContainer).values()) {
    for (const { instance } of module.providers.values()) if (instance instanceof Redis) clients.add(instance);
  }
  expect(clients.size).toBeGreaterThan(2); // the shared one, those of the stream, of health and of the fan-out
  return [...new Set([...clients].map(({ options }) => options.port ?? 0))];
}
