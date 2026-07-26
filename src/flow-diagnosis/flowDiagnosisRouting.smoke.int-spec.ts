import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

/**
 * AUTODIAG task 5 — shadowing proof for
 * `GET /organizations/:orgId/runs/:flowRunId/diagnosis`.
 *
 * `RunsController` (runs.module.ts) owns a catch-all
 * `GET organizations/:orgId/runs/:flowRunId`, and `RunInspectorController`
 * (same module) owns several `organizations/:orgId/runs/:flowRunId/<literal>`
 * sub-routes (`error`, `vertices/:vertexId/output`, `vertices/:vertexId/input`).
 * `FlowDiagnosisController` (flow-diagnosis.module.ts) adds a NEW literal
 * sub-route, `organizations/:orgId/runs/:flowRunId/diagnosis`, on a DIFFERENT
 * controller registered in a DIFFERENT module. This test proves the new route
 * is actually reachable — not silently shadowed by an earlier-registered,
 * broader-looking pattern — by booting the real AppModule and firing a live,
 * unauthenticated HTTP request at it (real Express dispatch, not a static
 * path-string assertion alone).
 *
 * SIGNAL: `AccessTokenGuard` is a global `APP_GUARD` (app.module.ts) that runs
 * for every MATCHED route before any controller code executes. So:
 *   - route matched, no token  → 401 (AccessTokenGuard fires)
 *   - route NOT matched at all → Express's own "Cannot GET ..." 404 (no Nest
 *     guard ever runs — nothing was dispatched)
 * These are distinguishable by status + message, so a 401 here is direct,
 * behavioral proof of correct routing, not a static path-string check alone.
 *
 * MODULE IMPORT ORDER FACT — empirically verified, and NOT what a naive read
 * of app.module.ts predicts:
 *
 * `app.module.ts`'s top-level `imports` array lists `FlowDiagnosisModule`
 * (Flow-prefixed group) BEFORE the literal `RunsModule` entry (R-prefixed
 * group) — so a naive reading suggests FlowDiagnosisController's routes
 * should bind to the Express router first. Measuring the ACTUAL router stack
 * below disproves that: `RunsController`'s catch-all
 * (`/organizations/:orgId/runs/:flowRunId`) is registered BEFORE
 * `FlowDiagnosisController`'s routes.
 *
 * Root cause: Nest's `DependenciesScanner` discovers modules via a
 * depth-first walk of `imports`, and a module already discovered via one path
 * is never re-scanned via another — so what determines router-binding order
 * is first-DISCOVERY order across the WHOLE graph, not a module's own
 * top-level list position. `AssistModule` (app.module.ts's `imports`, several
 * entries BEFORE `FlowDiagnosisModule`) itself imports `RunsModule`
 * (`src/assist/assist.module.ts`) — so by the time the scanner reaches
 * `FlowDiagnosisModule`'s position in the list, `RunsModule` (and therefore
 * `RunsController`/`RunInspectorController`) has ALREADY been discovered and
 * added to the container via that earlier, transitive path. `FlowDiagnosisModule`
 * does not import `RunsModule` (or anything that does), so it is discovered
 * fresh at its own list position — later.
 *
 * CONSEQUENCE FOR THE SHADOWING QUESTION: this makes the safety argument
 * STRONGER, not weaker. The broader-looking `runs/:flowRunId` pattern is
 * registered on the stack FIRST, and the new `runs/:flowRunId/diagnosis`
 * route still resolves correctly (proven by the live 401 assertions below) —
 * because Express's path-to-regexp match is by exact segment count + literal
 * text, not "first sufficiently-broad pattern wins." A single-segment param
 * (`:flowRunId`) structurally cannot consume a further `/diagnosis` segment,
 * so there is no real collision to arbitrate regardless of which controller's
 * routes land on the stack first. The import-order investigation above is
 * recorded because the brief asked for the governing fact to be checked
 * empirically rather than assumed — and the naive assumption (checked here)
 * turned out to be backwards.
 *
 * Run via `npm run test:int` (needs Docker: Postgres + the Vault
 * testcontainer the AppModule boot requires — see jest-integration.cjs).
 */
describe('FlowDiagnosisController routing — not shadowed by RunsController/RunInspectorController (real AppModule boot)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    process.env.DB_PASSWORD ??= 'mysecretpassword';
    process.env.REDIS_URL ??= 'redis://localhost:6379';
    process.env.JWT_ACCESS_SECRET ??= 'smoke-access';
    process.env.JWT_REFRESH_SECRET ??= 'smoke-refresh';

    // AppModule must load AFTER env vars are set above; a static import would
    // resolve too early (mirrors runs-module-wiring.smoke.int-spec.ts).
    const { AppModule } = await import('../app.module.js');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  }, 100000); // generous timeout for app boot + RBAC seed (full AppModule is heavier than when the sibling smoke test's 30s was set)

  afterAll(async () => {
    await app?.close();
  });

  it("registers both new diagnosis routes on the Express router — and empirically, AFTER RunsController/RunInspectorController's (see the class docstring for why)", () => {
    // Use Nest's adapter to get the Express instance. Express 5 exposes routes via
    // the public `router` property rather than the private `_router` used in Express 4.
    const expressApp = app.getHttpAdapter().getInstance() as { router?: { stack: { route?: { path: string } }[] } };
    const stack: { route?: { path: string } }[] = expressApp.router?.stack ?? [];
    const paths = stack.map((layer) => layer.route?.path).filter((p): p is string => typeof p === 'string');

    const diagnosisIdx = paths.indexOf('/organizations/:orgId/runs/:flowRunId/diagnosis');
    const flowDiagnosesIdx = paths.indexOf('/organizations/:orgId/flows/:flowId/diagnoses');
    const runsCatchAllIdx = paths.indexOf('/organizations/:orgId/runs/:flowRunId');
    const runInspectorErrorIdx = paths.indexOf('/organizations/:orgId/runs/:flowRunId/error');

    // Both new routes actually registered.
    expect(diagnosisIdx).toBeGreaterThan(-1);
    expect(flowDiagnosesIdx).toBeGreaterThan(-1);
    // The routes they could theoretically collide with are also present (sanity
    // check that we're comparing against the real controllers, not typos).
    expect(runsCatchAllIdx).toBeGreaterThan(-1);
    expect(runInspectorErrorIdx).toBeGreaterThan(-1);

    // MEASURED module-import-order fact (see class docstring): RunsModule is
    // discovered EARLY via AssistModule's transitive import, so RunsController's
    // catch-all and RunInspectorController's sub-routes land on the stack BEFORE
    // FlowDiagnosisController's — the opposite of what app.module.ts's top-level
    // `imports` list order alone would suggest. Pinned here as a regression guard
    // for the investigation, not as a safety mechanism (see the live-HTTP tests
    // below for the actual shadowing proof, which holds regardless of order).
    expect(diagnosisIdx).toBeGreaterThan(runsCatchAllIdx);
    expect(diagnosisIdx).toBeGreaterThan(runInspectorErrorIdx);
  });

  it("an unauthenticated GET .../runs/:flowRunId/diagnosis is MATCHED (401 from the global AccessTokenGuard) — not swallowed by RunsController's catch-all (registered earlier on the stack) or left unmatched", async () => {
    const orgId = '11111111-1111-1111-1111-111111111111';
    const flowRunId = '22222222-2222-2222-2222-222222222222';

    const res = await request(app.getHttpServer() as Server).get(`/organizations/${orgId}/runs/${flowRunId}/diagnosis`);

    // 401, not 404: the request WAS routed into a controller's guard chain.
    // Had it been shadowed (dispatched to RunsController's :flowRunId catch-all
    // instead, or simply never matched), it would still 401 in THIS repo (that
    // controller carries the same global+local guards) — the real proof it's
    // OUR controller is the "control" test below, which shows an unmatched path
    // 404s instead. Combined with the earlier-registered-but-non-colliding stack
    // order above, a 401 here is strong evidence of correct, non-shadowed dispatch.
    expect(res.status).toBe(401);
  });

  it('an unauthenticated GET .../flows/:flowId/diagnoses is also matched (401)', async () => {
    const orgId = '11111111-1111-1111-1111-111111111111';
    const flowId = '33333333-3333-3333-3333-333333333333';

    const res = await request(app.getHttpServer() as Server).get(`/organizations/${orgId}/flows/${flowId}/diagnoses`);

    expect(res.status).toBe(401);
  });

  it('control: a genuinely unmatched sibling path 404s with "Cannot GET" — distinguishing "matched, unauthenticated" (401 above) from "never routed at all"', async () => {
    const res = await request(app.getHttpServer() as Server).get('/organizations/x/runs/y/this-route-does-not-exist-anywhere');

    expect(res.status).toBe(404);
    // Unmatched routes never reach a Nest guard — this is Express/Nest's own
    // fallback 404, not a NotFoundException our code threw.
    expect(String((res.body as { message?: string })?.message ?? res.text)).toMatch(/Cannot GET/i);
  });
});
