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
runs svc's entire migration chain against a fresh database, and then takes a
dependency down — minutes, not seconds, and Docker-dependent.

## Scenarios

| Spec | Injected failure | What it pins |
|---|---|---|
| `redis-down-at-boot.chaos-spec.ts` | `REDIS_URL` → a port nothing listens on | **RES-SVC-2** the HTTP port binds at all (the two `onModuleInit` `XGROUP CREATE`s are deadline-bounded); **RES-SVC-4** `GET /health` answers in <500 ms (`@SkipThrottle()` on `AppController`); **RES-SVC-1/-4** `GET /health/ready` → 503 naming redis, bounded below 3 s |
| `redis-killed-under-load.chaos-spec.ts` | healthy app, then a real `docker stop` on Redis, then `docker start` | liveness still <500 ms; a **throttled** route still answers (bounded by **RES-SVC-1**'s `commandTimeout: 2000`); `queue.add` rejects inside **RES-SVC-3**'s 5 s deadline and `enqueue()` maps it to `PostCommitEnqueueError`; readiness returns to 200 with **no restart** |
| `postgres-down.chaos-spec.ts` | real `docker stop` on its own Postgres, plus real `57P01` / pool-checkout-timeout errors | **RES-SVC-5** the 503 `DB_UNAVAILABLE` + `Retry-After: 5` mapping, asserted against errors a live Postgres actually produced, with a `42P01` negative control; a repo-backed route answers with a bounded 5xx rather than hanging; lazy pool recovery with no restart |
| `vault-down.chaos-spec.ts` | `VAULT_ADDR` → a dead port | **RES-SVC-6** boot completes and binds (both `OnApplicationBootstrap` Vault hooks log-and-continue); **RES-SVC-5** `POST /internal/runs/:runId/resolve-secrets` → 503 + `Retry-After`, not a 500, bounded; an unsigned call still 401s |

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

## Known gap this tier documents

**A stopped Postgres still produces a 500, not the RES-SVC-5 503.**
`isDbUnavailableError` keys off SQLSTATE — class `08`, `57P01/02/03`,
`53300/53400` — plus pg's `timeout exceeded when trying to connect` message.
A container that is simply *gone* produces neither: `pool.connect()` rejects with
an `AggregateError` whose `code` is `ECONNREFUSED` and whose `message` is empty
(Node races A/AAAA records and aggregates the failures). So the transport-level
shape of "Postgres is not running" — arguably the commonest DB outage — is not
classified.

`postgres-down.chaos-spec.ts` therefore asserts the 503 contract against the
shapes the classifier *does* cover (a genuine `57P01`, a genuine pool-checkout
timeout) and asserts only "bounded 5xx, no hang, recovers" for the
container-stopped case. If `isDbUnavailableError` is widened to include the
transport codes, tighten that assertion to `503` + `Retry-After` in the same
change.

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
