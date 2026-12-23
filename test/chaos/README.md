# Chaos smoke tier

```bash
npm run test:chaos                                   # the whole tier
npm run test:chaos -- --testPathPatterns=redis-down  # one scenario
```

Requires Docker. Nothing else — the tier starts and stops every dependency it
uses.

Ordinary tests assert what svc does when everything works. These assert what it
does when Postgres, Redis or Vault **does not**. They exist because the
2026-08-18 resilience audit (`meta/docs/resilience-audit/2026-08-18-svc.md`)
found that svc's worst failure mode — Redis down ⇒ svc 100% down, silently,
unable to restart — was invisible to every existing tier: the unit gate mocks
the clients, and the e2e/int tiers only ever run against healthy infrastructure.
The audit's own closing note asked for exactly this: *"Chaos test: boot svc with
Redis unreachable, and kill Redis under load. One integration test asserting
'`GET /health` still answers within 1s' would have caught the throttler hang."*

Deliberately **not** wired into `npm test`. Each spec boots the full `AppModule`,
after svc's entire migration chain has run against a fresh database, and then takes a
dependency down — minutes, not seconds, and Docker-dependent.

## Scenarios

| Spec | Injected failure | What it pins |
|---|---|---|
| `redis-down-at-boot.chaos-spec.ts` | `REDIS_URL` → a port nothing listens on | **RES-SVC-2** `app.init()` completes on an app with nothing stubbed, and the HTTP port binds — i.e. no unbounded Redis await anywhere on the boot path; **RES-SVC-4** `GET /health` answers in <500 ms (`@SkipThrottle()` on `AppController`); **RES-SVC-1/-4** **svc-911-01** `GET /health/ready` → 200 naming redis in `degraded`, bounded below 3 s |
| `redis-killed-under-load.chaos-spec.ts` | healthy app, then a real `docker stop` on Redis, then `docker start` | liveness still <500 ms; a **throttled** route still answers (bounded by **RES-SVC-1**'s `commandTimeout: 2000`); `queue.add` rejects inside **RES-SVC-3**'s 5 s deadline and `enqueue()` maps it to `PostCommitEnqueueError`; readiness stays 200, names redis in `degraded`, and reports it up again with **no restart**; **SHUTDOWN-DRAIN-HANG** the real `app.close()` returns in well under the shared deadline during the outage |
| `postgres-down.chaos-spec.ts` | real `docker stop` on its own Postgres, plus five real error shapes captured from a live server | **RES-SVC-5** the 503 `DB_UNAVAILABLE` + `Retry-After: 5` mapping for `57P01`, pool-slot timeout, connect-phase timeout (**PG-HANDSHAKE-TIMEOUT-SHAPE**) and `ECONNREFUSED` (by hostname AND by IP — different objects), with a `42P01` negative control; a repo-backed route answers with a bounded 5xx rather than hanging; lazy pool recovery with no restart |
| `vault-down.chaos-spec.ts` | `VAULT_ADDR` → a dead port | **RES-SVC-6** boot completes and binds (both `OnApplicationBootstrap` Vault hooks log-and-continue); **RES-SVC-5** `POST /internal/runs/:runId/resolve-secrets` → 503 + `Retry-After`, not a 500, bounded; an unsigned call still 401s |
| `shutdown-drain.chaos-spec.ts` | real BullMQ queue + worker on their own Redis, no app; Redis healthy, down, or killed mid-drain | **SHUTDOWN-DRAIN-HANG** a running job finishes and is recorded when Redis is healthy; with Redis down everything closes in milliseconds and parked commands reject; one shared deadline holds even under a job that overruns it, and the process stays responsive when that job settles later |

## How an outage is injected

Real `docker stop` / `docker start`, through testcontainers' own runtime client
— no proxy, no fault-injection shim. The app observes the same
refused-then-recovered sequence a real node failure produces.

That only works because the containers bind a **fixed host port**
(`withExposedPorts({ container, host })`, `helpers/chaosInfra.ts`). With
testcontainers' default ephemeral mapping, `docker start` hands back a *different*
host port, so the app's `REDIS_URL` / `DB_PORT` would point at nothing after
recovery and "recovers without a restart" could not be tested at all. The port is
reserved at runtime via `listen(0)`, never hard-coded, so it cannot collide with
anything the developer is running.

Where a dependency only needs to be **absent** (Redis at boot, Vault), the tier
uses a reserved-but-unbound port instead of a container: connects are refused
instantly, which is the exact condition, and there is no container to pay for.

## Safety: the developer's own services are never touched

`setup-chaos-env.ts` runs last in `setupFiles` and force-overrides every endpoint
`.env` supplies — `DB_HOST`/`DB_PORT`, `REDIS_URL`, `VAULT_ADDR`,
`TOKEN_SVC_BASE_URL`, `EVAL_SVC_BASE_URL` — to dead `127.0.0.1` ports and
unroutable hostnames. A spec that forgets to point itself at its own container
gets an immediate `ECONNREFUSED` instead of silently migrating (or truncating)
the local dev database. `DB_NAME` is pinned to `kf_chaos_test`, which exists only
inside a chaos container and still satisfies the `assertTestDb` `*_test`
backstop.

Cleanup: every container handle's `stop()` removes it, called from `afterAll`
inside a `finally` so a failing assertion cannot leak one, with testcontainers'
Ryuk sidecar as the backstop for an interrupted run. Nothing here stops or
removes a container it did not start.

## What this tier has already caught

Written against `origin/main` at `9847d755`, the tier failed on its first real
run — for four different reasons, all genuine svc defects, none of which any
existing tier could see (the unit gate mocks the clients; the e2e/int tiers only
run against healthy infrastructure). All four are now fixed:

| Found | Fixed in |
|---|---|
| `AppModule` was **uninstantiable** — `BudgetModule` and `TiersModule` each injected the writer `FlowRun` repo without registering it. svc could not boot at all, and `tsc` cannot see this class. | `3ce1da15` |
| **RES-SVC-2 was incomplete.** Two more lifecycle hooks awaited an unbounded Redis op inside `app.init()` — `RateLimitAlertSubscriberService.onModuleInit` (`subscribe`) and `TriggerPollScheduler.onApplicationBootstrap` (`getRepeatableJobs`) — so the audit's #1 failure mode (Redis down ⇒ the port never binds, silently) was still live. | `a70926e3` |
| **RES-SVC-5's classifier missed the commonest outage.** A stopped Postgres produces a Node errno, not a SQLSTATE — and by hostname it is an `AggregateError` with `code` hoisted but `message` EMPTY, defeating a message-based check. `docker stop postgres` was a bare 500. | `d7bb1213` |

The gap-pin pattern is what made the last one legible: a test that asserts the
CURRENT (wrong) behaviour, named `GAP:`, carrying the exact fix and an
instruction to delete it. It is green while the hole exists and goes red the
moment someone closes it.

## Diagnostic: which hook is hanging `app.init()`?

`helpers/bootHangDiagnostic.ts` is test tooling for the tier's nastiest failure
mode. When a lifecycle hook awaits an unbounded Redis command, nothing rejects
and nothing is logged — `init()` simply never returns, and all you learn from a
failing test is that it did not return. Finding the two hooks fixed in
`a70926e3` meant wrapping every hook in the graph and asking which had started
but never settled; this ships that so the next regression names itself.

```ts
const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
const tracker = instrumentLifecycleHooks(moduleRef); // AFTER compile, BEFORE init
assertInstrumented(tracker);                         // floor check — see below
const app = moduleRef.createNestApplication();
// race app.init(); on timeout, assert against tracker.reportPending()
```

It is wired into the "completes app.init() with NOTHING stubbed" test in
`redis-down-at-boot.chaos-spec.ts`, which asserts against `reportPending()`
rather than an opaque sentinel, so a hang prints something like:

```
app.init() did not settle. 1 of 44 started lifecycle hooks are STILL RUNNING (70 instrumented):
  - RateLimitAlertSubscriberService.onModuleInit()  [RateLimitModule]  still running after 60002ms
```

`assertInstrumented` is not optional ceremony. Nest exposes no public type for
the container, so the walk is structural; if a future Nest reshapes it the walk
silently wraps nothing, and a genuine hang would then report "0 hooks still
running" — which reads as evidence the hang is *elsewhere*. The floor (20, versus
70 actually instrumented today) makes a broken walk fail as a broken walk.

`boot-hang-diagnostic.chaos-spec.ts` self-tests all of this against a module with
one deliberately-hanging hook: the report must name that hook, must not name the
hooks that completed, and the floor check must throw. It needs no containers and
runs in about a second.

## Adding a scenario

1. `test/chaos/<name>.chaos-spec.ts`.
2. Start what you need from `helpers/chaosInfra.ts` in `beforeAll`; stop it in
   `afterAll` inside a `finally`.
3. Set the `DB_*` / `REDIS_URL` / `VAULT_ADDR` env from the handles **before**
   `await import('../../src/app.module.js')`. The dynamic import is not optional:
   `app.module.ts` reads those vars at module-evaluation time, inside the
   `TypeOrmModule.forRoot` argument objects, so a static import resolves too
   early and pins the poisoned defaults.
4. Bound every assertion in wall-clock time. "It answered" is the whole point;
   an unbounded assertion passes just as happily against a hang that finishes
   before the jest timeout.
