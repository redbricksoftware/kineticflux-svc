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

[![M8ven Verified](https://m8ven.ai/badge/mcp/redbricksoftware/kineticflux-svc?variant=verified)](https://m8ven.ai/mcp/redbricksoftware/kineticflux-svc?s=readme)

<p align="center">
  <img src="https://img.shields.io/badge/NestJS-12-E0234E?logo=nestjs&logoColor=white" alt="NestJS 12" />
  <img src="https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&logoColor=white" alt="TypeScript 6" />
  <img src="https://img.shields.io/badge/PostgreSQL-TypeORM-4169E1?logo=postgresql&logoColor=white" alt="PostgreSQL and TypeORM" />
  <img src="https://img.shields.io/badge/Redis-BullMQ-DC382D?logo=redis&logoColor=white" alt="Redis and BullMQ" />
  <img src="https://img.shields.io/badge/Secrets-HashiCorp%20Vault-FFEC6E?logo=vault&logoColor=black" alt="HashiCorp Vault" />
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#project-setup">Setup</a> ·
  <a href="#local-dev-prerequisites">Local Development</a> ·
  <a href="#database-migrations">Migrations</a> ·
  <a href="#run-tests">Tests</a> ·
  <a href="#license">License</a>
</p>

NestJS 12 + TypeORM + Postgres backend service for the kineticflux iPaaS — REST API, org-scoped RBAC, runner-terminal bridge.

## Quick start

Kinetic Flux for your own company, on a computer with [Docker](https://docs.docker.com/get-docker/):

```bash
curl -fsSLO https://raw.githubusercontent.com/redbricksoftware/kineticflux-svc/main/deploy/simple/compose.yaml
docker compose up -d
docker compose logs svc | grep setup
```

Open the link that the last command shows, make your account, and build a flow. There is nothing to
fill in: keys and passwords are made at the first start.

| | Simple | Full |
|---|---|---|
| For | One company that runs it for itself | More work, and billing |
| Runs | web, svc, one runner, Postgres, Valkey | the same with more runners, token-svc, eval-svc, sse-gateway and your Vault |
| Guide | [deploy/simple](deploy/simple/README.md): https, email, updates, backups | [deploy/full](deploy/full/README.md), also how to get there from the simple one |

The rest of this page is for working on svc itself.

## Project setup

```bash
npm install
```

## Local-dev prerequisites

After `npm install`, svc needs Postgres, Redis, and a place for secrets. The simplest
is Postgres itself, without HashiCorp Vault:

```bash
npm run secret-store -- new-key ~/.kineticflux/secret-store.key
# in .env
SECRET_STORE=builtin
SECRET_STORE_KEY_FILE=/home/you/.kineticflux/secret-store.key   # the whole path
```

See [Where secrets are stored](#where-secrets-are-stored) for what that means. Without
these settings svc uses Vault, as it always has. Then **enable the Vault transit
secrets engine before booting svc**. The per-org vault wizard (`/organizations/:orgId/settings/vault` →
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

## Where secrets are stored

Credentials of connectors, webhook secrets, OAuth apps and the keys of Assist are in a
secret store. There are two, with the same features:

| | `SECRET_STORE=builtin` | `SECRET_STORE=vault` |
|---|---|---|
| Where | encrypted, in the Postgres of svc | HashiCorp Vault (KV v2 and Transit) |
| You run | nothing more, and keep one key file | Vault, and its unsealing, backup and policies |
| Settings | `SECRET_STORE_KEY_FILE` | `VAULT_*` |

Without `SECRET_STORE`, it is Vault, because that is what installations from before there
was a choice have. The database remembers which store has its secrets. svc does not start
with the other one, or with another key: every secret would look as if it were missing.

Only svc talks to the store. The runner gets what a run needs from svc, and its database
users have no rights on these tables.

### The built-in store

It needs a master key: 32 random bytes, as base64 or hex. Make one with either of these:

```bash
npm run secret-store:prod -- new-key /etc/kineticflux/secret-store.key
(umask 077; openssl rand -base64 32 > /etc/kineticflux/secret-store.key)
```

- `SECRET_STORE_KEY_FILE`: the file. It must be readable by the user that svc runs as, and
  by nobody else. svc refuses it when others have any right to it, or when its group may
  write (a Kubernetes secret needs `defaultMode: 0440` and an `fsGroup`).
- `SECRET_STORE_KEY`: the key itself, where files are not possible. Prefer the file:
  variables are easily shown by tools that describe a process or container.
- `SECRET_STORE_POOL_MAX`: database connections of the store for each svc, 5 by default.
  svc holds one more, with either store, for as long as it runs. By that, the commands below
  see that it runs, and refuse. Behind a pooler in transaction mode they cannot rely on it:
  make sure yourself that svc is stopped, and give the commands a direct connection.

**Keep a copy of the key, apart from the backups of the database.** A backup without the
key cannot be used for secrets, and nobody can help with that. Together in one place, they
protect nothing.

Every organization has a data key of its own, which is encrypted with the master key.
Values are encrypted with AES-256-GCM, and bound to their organization, name and version.

**What it protects against:** somebody who gets the database, a backup, a replica, or the
disk of the database server, but not the key. Values that are changed, or put in the place
of others, are refused.

**What it does not protect against:**

- Somebody who has both the database and the key. They can read every secret, except
  those of an organization that has its own vault with automatic unlock switched off:
  these need the token of the organization too.
- Somebody who controls a running svc. It has the key in memory. With Vault they could
  read secrets as well, but only as long as they have access, they would not take a key
  with them, and Vault has its own log of it.
- Somebody who can write to the database and puts back an older state of it.
- Old copies. What is deleted or destroyed is still in older backups and in the
  write-ahead log of Postgres, encrypted. Whoever has one of those and the key of that
  time can read it. This is also so after an organization has destroyed its old data
  because its token had leaked. If that matters, change the master key, delete the older
  backups, and then the old key. With Vault, such a backup is useless without a backup of
  Vault.

**Prefer Vault** when you run it already, when rules ask for a key that svc never has, for
a hardware module or for a log that svc cannot change, or when those who run the database
and those who may read secrets must be different people.

### Changing the master key

For instance when somebody who knew it leaves. It encrypts the data keys again, in one
transaction, so it takes moments. Interrupted, nothing has changed; repeat it.

```bash
# stop every svc
SECRET_STORE_NEW_KEY_FILE=/etc/kineticflux/new.key npm run secret-store:prod -- rotate-key
# set SECRET_STORE_KEY_FILE to the new file, start svc
```

Keep the old key for as long as you keep backups from before. Somebody who had the old key
and a copy of the database has the data keys, and can read what was in that copy and what
is added under the same data keys later if they get another copy. If you believe that this
has happened, change the credentials themselves.

### Moving to the other store

Both ways, with the settings of both stores present (`VAULT_*` and `SECRET_STORE_KEY_FILE`):

```bash
# stop every svc, make a backup
npm run secret-store:prod -- move builtin    # or: move vault
# set SECRET_STORE to the new store, start svc, see that it works, make a new backup
npm run secret-store:prod -- delete-old
```

`move` copies every secret, reads each copy back, and then changes the database over in one
transaction. Interrupted, svc still works with the old store, and you can repeat it. It asks
for no organization's token. Nothing is deleted before `delete-old`, which first checks that
the new store has everything. Run it before you switch the old Vault off. A backup of the database from before the move needs the old
store as it was. Before moving to Vault, prepare it as in the
prerequisites above; svc may not delete Transit keys there, so after
moving away from it, remove those (`org-kek-…`, `org-unseal-…`) yourself.

`npm run secret-store:prod -- status` says where the secrets are. In a checkout, the
commands are `npm run secret-store -- …`.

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
- With `SECRET_STORE=vault`, `vault /v1/sys/health` must be reachable from svc (no token required for that endpoint). With the built-in store, its row says whether svc can use it.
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

## Leaving services out

svc normally has token-svc for credits and billing and eval-svc for comparing language models. An
installation without them has to say so, so that a forgotten address never turns off billing in silence:

- `TOKEN_SVC_ENABLED=false`: nothing is checked, billed, queued or retried, costs use the built-in
  prices, and the web app hides the pages for it. Tokens are still counted, see **Token use**.
- `EVAL_SVC_ENABLED=false`: its pages are hidden.
- `PRO_SERVICE_QUOTES_ENABLED=false`: nobody can ask for paid help with building a flow. The pages and
  buttons for quotes are hidden, and the assistant doesn't suggest one.
- `MAILER_PROVIDER=none`: see below.

## One address for everything

`PUBLIC_URL`, for example `https://flows.example.com`, is for an installation where the web app and svc
(under `/api`) have the same address. `WEB_ORIGIN`, `WEB_BASE_URL`, `CORS_ALLOWED_ORIGINS`,
`PUBLIC_BASE_URL`, `SVC_PUBLIC_URL` and every `…_REDIRECT_URI` follow from it, unless they are set
themselves. It must be `https`; only `http://localhost` may go without.

`INTERNAL_HTTP_HOSTS=runner,vault` names the containers of a private network that svc may call over
plain `http`. Everything else needs `https`.

## The first account

With `FIRST_ACCOUNT_CODE` (at least 20 random characters) and an empty database, svc writes a link with
the code into its log. Whoever opens it makes the first account, which owns the organization and
also runs the platform. That works once. It cannot be combined with `ALLOW_MULTIPLE_ORGANIZATIONS`.

## Email

svc sends links to set or reset a password, and notices. `MAILER_PROVIDER` says how:

| Value | What happens |
|---|---|
| `log` (default) | Nothing is sent, svc only writes a line to its log. The admin pages say so. svc does not start with it in production. |
| `smtp` | Through any mail provider or a server of your own: `SMTP_HOST`, `SMTP_PORT`, `SMTP_TLS`, `SMTP_USER`, `SMTP_PASSWORD`, `MAIL_FROM_ADDRESS`. |
| `none` | Nothing is sent, also in production. Where a link would have gone out, the page shows it to whoever may invite or reset, to pass it on. |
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

The runner is not a package of svc. `runner.commit` has the commit that this version belongs to, and `src/catalog/catalog.v1.json` is the catalog of that commit, a copy of its `catalog/catalog.v1.json` (`npm run sync:catalog`, `npm run check:catalog`). The catalog is changed there, never here. Connection tests and the reading of SQS, Pub/Sub and Kafka happen in its `probe` and `triggers` modes, see `RUNNER_PROBE_URL` and `RUNNER_TRIGGERS_URL` in `.env.example`.

## Run tests

```bash
# unit tests
npm test

# e2e tests. Four of them start the worker of the runner, in the image that RUNNER_IMAGE names
# (by default kineticflux-runner:local). Its repository publishes one for each commit:
#   export RUNNER_IMAGE="ghcr.io/redbricksoftware/kineticflux-runner:sha-$(cat runner.commit)"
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
