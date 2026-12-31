<h1 align="center">kineticflux-svc</h1>

<p align="center">
  Backend REST API for the Kinetic Flux iPaaS — flows, connectors, org-scoped RBAC, and the bridge to the flow runner.
</p>

<p align="center">
  <a href="https://github.com/redbricksoftware/kineticflux-svc/blob/main/package.json"><img src="https://img.shields.io/github/package-json/v/redbricksoftware/kineticflux-svc?color=0ea5e9&label=version" alt="Version" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Elastic%202.0-22c55e" alt="License: Elastic License 2.0" /></a>
  <a href="https://github.com/redbricksoftware/kineticflux-svc/actions/workflows/ci.yml"><img src="https://github.com/redbricksoftware/kineticflux-svc/actions/workflows/ci.yml/badge.svg?branch=main" alt="Build Status" /></a>
  <a href="https://github.com/sponsors/redbricksoftware"><img src="https://img.shields.io/badge/Sponsor-GitHub%20Sponsors-ea4aaa?logo=githubsponsors&logoColor=white" alt="Sponsor RedBrick Software" /></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/NestJS-12-E0234E?logo=nestjs&logoColor=white" alt="NestJS 12" />
  <img src="https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&logoColor=white" alt="TypeScript 6" />
  <img src="https://img.shields.io/badge/PostgreSQL-TypeORM-4169E1?logo=postgresql&logoColor=white" alt="PostgreSQL and TypeORM" />
  <img src="https://img.shields.io/badge/Redis-BullMQ-DC382D?logo=redis&logoColor=white" alt="Redis and BullMQ" />
  <img src="https://img.shields.io/badge/Secrets-HashiCorp%20Vault-FFEC6E?logo=vault&logoColor=black" alt="HashiCorp Vault" />
</p>

<p align="center">
  <a href="#project-setup">Setup</a> ·
  <a href="#local-dev-prerequisites">Local Development</a> ·
  <a href="#database-migrations">Migrations</a> ·
  <a href="#run-tests">Tests</a> ·
  <a href="#license">License</a>
</p>

NestJS 12 + TypeORM + Postgres backend service for the kineticflux iPaaS — REST API, org-scoped RBAC, runner-terminal bridge.

## Project setup

```bash
npm install
```

## Local-dev prerequisites

After `npm install` and standing up the Postgres + Redis + Hashicorp Vault
docker containers, **enable the Vault transit secrets engine before booting
svc**. The per-org vault wizard (`/organizations/:orgId/settings/vault` →
Initialize) calls `transit/keys/...` on the Vault server; without the engine
mounted, the wizard fails with an opaque "Something went wrong. Contact
support." in the UI and `Vault transitCreateKey failed (404)` in svc logs.

```bash
# one-time, against your local dev Vault container
docker exec \
  -e VAULT_ADDR=http://127.0.0.1:8200 \
  -e VAULT_TOKEN=$(grep '^VAULT_TOKEN=' .env | cut -d= -f2-) \
  vault \
  vault secrets enable transit
```

`secret/` (KV v2) and `transit/` are the two engines svc expects. Verify
both are mounted with `docker exec ... vault secrets list`. If the Vault
container is sealed, unseal it first (`vault operator unseal <KEY>`).

You will also need to add a matching `SVC_INTERNAL_TOKEN` to both
`svc/.env` and `runner/.env` for the runner→svc terminal-events bridge
(`/internal/runs/:flowRunId/terminal`); pick any 32-byte hex value via
`openssl rand -hex 32` and set it identically in both files.

To change it without an outage: start every svc with the new value in
`SVC_INTERNAL_TOKEN` and the old one in `SVC_INTERNAL_TOKEN_PREVIOUS`, then restart
runner and sse-gateway with the new value. When svc no longer warns about
`SVC_INTERNAL_TOKEN_PREVIOUS`, remove it and restart svc.

## One organization per installation

This release supports one organization per installation, and svc enforces it: while
one exists, creating another is refused (409 `SINGLE_ORGANIZATION_ONLY`). A suspended
organization counts, a deleted one does not. The reason is that organizations are not
yet protected from each other's memory use. Support for several is planned for a later
release.

`ALLOW_MULTIPLE_ORGANIZATIONS=true` allows more than one. It is off by default, takes effect
when svc restarts, and is meant for development. If an installation already has several
organizations and the setting is off, all of them keep working, and svc logs a warning
when it starts.

Separately from this, the [license](#license) does not allow offering this software to
third parties as a hosted or managed service. That holds whatever the setting is.

## Database migrations

svc does not migrate at start-up. Every deployment, self-hosted ones included, has
a step of its own that runs before the new instances start:

```bash
npm run migration:run:prod   # the same build and DB_* variables as svc
```

It needs no dev dependencies, and has been tried in a plain `node:24-bookworm-slim`
container as a user without root rights. Its database user must be allowed to change the
schema. If svc itself uses another user, give that one rights on the new tables. If your connection goes through a pooler in transaction mode, give this
step a direct connection, because it holds a session lock.

- **While the previous version runs:** fine, as long as the migration itself keeps
  it working. Each statement waits at most 5 seconds for a busy table, and the
  migration is tried 6 times, unless it runs without a transaction. Only CREATE INDEX CONCURRENTLY waits longer, which
  holds up nobody. Requests that need the table wait during each try, and for as long as the
  migration itself then holds it.
- **Twice at once:** the second run waits, then finds nothing to do.
- **When it fails:** the exit code is 1. Migrations that finished are kept. Fix the
  cause and run it again. After a failed CREATE INDEX CONCURRENTLY, the next run
  first asks you to remove the unfinished index.
- **Rolling back svc:** an older build starts on a newer database. Migrations are
  not undone.

An instance checks at start-up that the database, and the read replica if there is
one, have every migration of its build. If not, it tries again for half a minute and
then exits with the number of missing migrations and this command.

Locally, `npm run start`, `start:dev` and `start:debug` run `migration:run` first. The
e2e, integration and chaos tiers migrate their own databases.

## Database users of the runner

The worker and the reaper of the runner connect to this database, each with a user of its own that can do nothing but call the
functions made for it in the schema `runner_v1`: it can read and write no table. The migrations make the two roles, without a
login. Make one user in each, with a database user that may create roles:

```sql
CREATE ROLE kf_worker_login LOGIN PASSWORD '…' IN ROLE kf_runner;
CREATE ROLE kf_reaper_login LOGIN PASSWORD '…' IN ROLE kf_reaper;
```

They go into `DATABASE_URL` of the worker and of the reaper. Neither needs the user of svc.

## How runs reach the workers

A run that waits is a row in `flow_runs`, and nothing else. A worker asks the database for the next one that it can execute.
Redis only carries a message that wakes the workers, so when it is away, runs start a few seconds later and none is lost.

svc writes each run together with the steps it needs, as component and version, and moves its graph to the versions that svc
has. A worker registers the steps that it knows, and gets only runs whose steps it knows all. A run that waits because no worker
knows a step says so on its page, with the step and the version.

### Order of a release

1. **The migrations of svc**, then
2. **svc**, then
3. **the workers and the reaper**.

While both versions run:

| | What waits |
|---|---|
| svc is new, workers are old | Runs with a component that has a new version. Those already waiting are prepared for the new version when svc starts and once a minute after that. They start as soon as the first new worker is there. Everything else goes on. |
| workers are new, svc is old | The same runs, until svc is new too: the old one still asks for the old versions. |
| two versions of svc | Nothing more. The old one never lowers a version that the new one has asked for. |

Going back to an older svc: runs that the newer one has prepared wait for workers of the newer version. Keep one until they are
through, or cancel those runs.

A release from before runs waited in the database (the workers of that time took them from queues in Redis) is different: those
workers cannot take runs from this svc, and new workers do not read the queues. Stop the old workers, then follow the order above.
Runs that were waiting are prepared and start.

## Required Postgres extensions

This service requires the following Postgres extensions enabled on every deployment (local, staging, prod). Each is enabled by a migration; you don't need to run anything manually, but DBAs reviewing the migration set should be aware:

| Extension | Required by | Migration that enables it |
|---|---|---|
| `pg_trgm` | `/platform/search` free-text search (trigram similarity) | `1700000000000-InitialSchema.ts` |

If a managed-Postgres provider blocks `CREATE EXTENSION`, the extension must be enabled out-of-band BEFORE running migrations.

### Platform admin v2b — event log

| Variable | Default | Purpose |
|---|---|---|
| `PLATFORM_EVENT_LOG_RETENTION_DAYS`     | 30      | Days to keep platform_event_logs rows before the daily prune job deletes them |
| `PLATFORM_EVENT_LOG_MAX_PAYLOAD_BYTES`  | 16384   | Max bytes per event payload after redaction; over this is replaced with a truncated marker |
| `PLATFORM_EVENT_LOG_SSE_MAX_PER_USER`   | 3       | Concurrent SSE connections per platform admin user |
| `PLATFORM_EVENT_LOG_SSE_BUFFER_SIZE`    | 200     | Per-consumer ring buffer size for SSE tail; overflow emits a gap marker |

### Platform admin v2a — impersonation

This service hosts the impersonation workflow under `/platform/impersonate/*`. Key operational facts:

| Variable | Default | Purpose |
|---|---|---|
| `IMPERSONATION_INITIAL_DURATION_MIN` | 60   | Initial session lifetime (minutes) at start. Sliding window — each request extends to `now + this`, capped at `startedAt + IMPERSONATION_HARD_CAP_HOURS`. |
| `IMPERSONATION_HARD_CAP_HOURS`       | 4    | Maximum session lifetime regardless of activity. |
| `IMPERSONATION_IDLE_TIMEOUT_MIN`     | 15   | Inactivity threshold the sweeper uses to auto-end a session with `endReason='idle'`. |
| `IMPERSONATION_SWEEPER_INTERVAL_MIN` | 5    | The `@Cron(EVERY_5_MINUTES)` interval; documented for ops, not read by the code today (changes require editing the decorator). |
| `IMPERSONATION_LOG_SAMPLE_RATIO`     | 0.1  | Per-request structured-log sampling (10%) so high-traffic admin browsing doesn't flood pino. |

The middleware adds one indexed read per authenticated request (partial index on `impersonation_sessions("adminUserId") WHERE "endedAt" IS NULL`). Cost is negligible — the index is small by construction (single-digit live rows).

Active impersonation sessions can be terminated immediately via `POST /platform/impersonate/end` (admin-self) or by the sweeper. Idle / hard-cap end is single-transaction per session, so partial sweeper failure is safe.

**Note on env parsing:** the four numeric env vars above are parsed via a `parseImpersonationEnvInt` helper that throws at use-time if the value is not a number above 0, e.g. `IMPERSONATION_INITIAL_DURATION_MIN=abc` → `Error: Env var … must be a positive finite number`. The error surfaces on the first impersonation request rather than at boot, so misconfiguration is visible immediately. Always set these to numeric values in deployment configs.

### Platform Admin — System Health

The system-health board (`/platform/health`) requires:

- `HEALTH_REDIS_URL` — env var, defaults to `REDIS_URL`. Set explicitly in prod if you want ops/infra Redis isolated from product Redis.
- `eval-svc /readyz` must be reachable from svc's network namespace (used by the eval-svc probe).
- `vault /v1/sys/health` must be reachable from svc (no token required for that endpoint).
- svc's runtime user needs `DELETE` permission on `platform_health_transition` (for the daily retention cron).
- The `runner-pool` row counts the workers that are registered in the database and gave a sign of life in the last 30 seconds. The reaper still writes its sign of life to Redis.

### Platform Admin — Queue & worker health

The queue-health board (`/platform/queue-health`) shares `HEALTH_REDIS_URL` with System Health (no new Redis config) and adds three tunables:

- `QUEUE_HEALTH_WEDGE_THRESHOLD_SECONDS` (default `120`) — a worker counts as "wedged" when its current RUNNING flow_run has not beat within this many seconds. Lower = more aggressive detection; raise if you see false positives on slow components.
- `QUEUE_HEALTH_POLL_INTERVAL_MS` (default `5000`) — snapshot tick cadence. One tick per cluster runs (gated by a Redis leader lock).
- `QUEUE_HEALTH_COMPLETED_SCAN_CEILING` (default `500`) — the count of successful runs of the last hour stops here for each tier, and the UI shows `500+`. A run counts by the time at which it was queued.

Everything on this board about runs and workers comes from the database. `runs-high`, `runs-default` and `runs-low` are the names of the three priority tiers; a worker shows those that it serves.

### Queue metrics — Prometheus / KEDA scrape target

`GET /admin/queue-metrics` (JSON) and `GET /admin/queue-metrics/prometheus`
(Prometheus exposition format) expose counts for dashboarding and KEDA autoscaling:
the runs of each priority tier (`runs-high`, `runs-default`, `runs-low`), counted in
the database, and the jobs of `usage-retry`. Waiting: can start now. Delayed: waits
for the time of its next attempt. Active: a worker has it. Failed: runs of the last
24 hours that failed or ran out of time. The two
routes have deliberately **different auth** (SSE-scaling ADR §5, M1):

- `GET /admin/queue-metrics` requires a user JWT with `PLATFORM_ADMIN` — same as
  every other `/admin/*` board.
- `GET /admin/queue-metrics/prometheus` is guarded instead by `MetricsScrapeGuard`
  — a constant-time compare of `Authorization: Bearer <METRICS_SCRAPE_TOKEN>`.
  A 15-minute admin JWT cannot be handed to a Prometheus scrape config, so this
  route intentionally does NOT go through the PLATFORM_ADMIN pipeline.

`METRICS_SCRAPE_TOKEN` **must be a secret distinct from `SVC_INTERNAL_TOKEN` and
`JWT_ACCESS_SECRET`** — never derive or default it from either (same
cross-domain-key-reuse lesson as `AGENT_TOKEN_LOOKUP_SECRET` / ASMISC-17). It is
**required independently in deployed envs** (production/staging) — the route
fail-closed rejects all requests when unset there. In dev
(`NODE_ENV` unset/`development`/`test`) it falls back to a fixed local default,
so local scraping works without extra env. Generate a real value with
`openssl rand -hex 32`.

### Platform Admin — Webhook deliverability

The webhook-deliverability board (`/platform/webhook-deliverability`) reads from the existing `webhook_deliveries` table and the `read` replica. No new env vars, no new Redis keys, no new domain events. Snapshot is built per-request; the client polls every 30 seconds.

Adding a new vendor to the User-Agent breakdown without a code release requires touching `svc/src/platform/webhook-deliverability/vendorMap.const.ts` — append one prefix → name pair and redeploy svc.

### Platform Admin — Connector vendor health

The connector vendor-health board (`/platform/connector-vendor-health`) reads from the existing `flow_run_vertex_results` table and the `read` replica. No new env vars, no new Redis keys, no new domain events. Snapshot is built per-request; the client polls every 30 seconds.

The `vendor` identifier on each row is derived from the manifest `componentId` at vertex execution time (e.g. `slack.postMessage` → `slack`). New connectors automatically appear in the rollup as soon as their first vertex completes — no code change needed.

### Platform Admin — Cost & usage rollup

The cost & usage board (`/platform/cost-usage`) composes (a) authoritative LLM spend from token-svc via the existing admin proxy, and (b) runner compute time from the local `flow_run_vertex_results` table on the `read` replica. token-svc returns per-org rollup over fixed 24h/7d windows from `GET /v1/admin/cost/cross-org-summary` (single conditional-aggregate over `usage_events`); svc outer-joins by orgId and left-joins svc `Organization` for display names. No new env vars, no new Redis keys, no new domain events, no new tables, no new indexes. Snapshot is built per-request; the client polls every 30 seconds.

## Calls to model vendors

Assist, flow diagnosis, the template screen and the quotes take the key and the address of the model from the settings of the organization or the platform, and nothing else. The variables that the vendors' SDKs read by themselves (`ANTHROPIC_*`, `OPENAI_*`) have no effect on them. Until now, `ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL` on svc sent the requests of all organizations without an address of their own, with their keys, to that address. If you used that for a gateway, route the traffic in your network instead: the settings have an address only for Ollama, not for Anthropic and OpenAI. The runner has the same rule.

## Email

svc sends links to set or reset a password, and notices. `MAILER_PROVIDER` says how:

| Value | What happens |
|---|---|
| `log` (default) | Nothing is sent, svc only writes a line to its log. The admin pages say so. svc does not start with it in production. |
| `smtp` | Through any mail provider or a server of your own: `SMTP_HOST`, `SMTP_PORT`, `SMTP_TLS`, `SMTP_USER`, `SMTP_PASSWORD`, `MAIL_FROM_ADDRESS`. |
| `ses` | Through Amazon SES: `AWS_REGION`, `MAIL_FROM_ADDRESS`, and the credentials of the machine. |

`.env.example` explains each setting. For Google Workspace, for example: `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=587`, and an app password of the account that sends.

**To see the mails on your machine,** start Mailpit with `docker compose -f docker-compose.mailpit.yml up -d`, take the settings from the head of that file, and open http://localhost:8025.

## Performance monitoring

Distributed tracing is built in via OpenTelemetry + Jaeger, gated behind an env flag so it's off by default.

**Start Jaeger:**
```bash
docker compose -f docker-compose.jaeger.yml up -d
```

**Run svc with tracing on:**
```bash
OTEL_ENABLED=true npm run start:dev
```

**Open Jaeger UI:** http://localhost:16686

Select the `kf-svc` service to see all HTTP requests, TypeORM queries, BullMQ jobs, and Redis calls with exact durations. Sort traces by duration to find bottlenecks.

The `OTEL_EXPORTER_OTLP_ENDPOINT` env var overrides the default `http://localhost:4317` if Jaeger is running elsewhere.

The `kf.queue.depth` observable gauge (per-queue `waiting + delayed`, `queue`
attribute) is fed by `QueueMetricsExporterService` from the same
`QueueMetricsService` the Prometheus text route above uses (SSE-scaling ADR §5,
M3) — with `OTEL_ENABLED=true` and a collector reachable at
`OTEL_EXPORTER_OTLP_ENDPOINT`, it exports alongside traces. With OTEL disabled
(the default) the registration is inert — no SDK is collecting, so the callback
is simply never invoked.

## Compile and run

```bash
# development
npm run start

# watch mode
npm run start:dev

# production mode
npm run start:prod
```

## The runner

The runner is not a package of svc. `runner.commit` has the commit that this version belongs to, and `src/catalog/catalog.v1.json` is the catalog of that commit (`npm run sync:catalog`, `npm run check:catalog`). Connection tests and the reading of SQS, Pub/Sub and Kafka happen in its `probe` and `triggers` modes, see `RUNNER_PROBE_URL` and `RUNNER_TRIGGERS_URL` in `.env.example`.

## Run tests

```bash
# unit tests
npm test

# e2e tests. Four of them start the worker of the runner: build its image at the commit in
# runner.commit (`--target runtime-worker`) and name it in RUNNER_IMAGE, by default kineticflux-runner:local.
npm run test:e2e

# integration tests (real Postgres / Redis)
npm run test:int

# test coverage
npm run test:cov

# chaos smoke tests — boots the app against containers this tier starts, then
# takes Postgres / Redis / Vault DOWN and asserts svc degrades instead of
# hanging. Docker required; slow; deliberately outside `npm test`.
# See test/chaos/README.md for the per-scenario map.
npm run test:chaos
```

## Contributing

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Please report security problems privately, as described in [SECURITY.md](SECURITY.md).

## License

[Elastic License 2.0](./LICENSE) © Red Brick Software. You can use, modify, and self-host this software, but you may
not offer it to third parties as a hosted or managed service.
