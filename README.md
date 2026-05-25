<p align="center">
  <a href="http://nestjs.com/" target="blank"><img src="https://nestjs.com/img/logo-small.svg" width="120" alt="Nest Logo" /></a>
</p>

[circleci-image]: https://img.shields.io/circleci/build/github/nestjs/nest/master?token=abc123def456
[circleci-url]: https://circleci.com/gh/nestjs/nest

  <p align="center">A progressive <a href="http://nodejs.org" target="_blank">Node.js</a> framework for building efficient and scalable server-side applications.</p>
    <p align="center">
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/v/@nestjs/core.svg" alt="NPM Version" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/l/@nestjs/core.svg" alt="Package License" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/dm/@nestjs/common.svg" alt="NPM Downloads" /></a>
<a href="https://circleci.com/gh/nestjs/nest" target="_blank"><img src="https://img.shields.io/circleci/build/github/nestjs/nest/master" alt="CircleCI" /></a>
<a href="https://discord.gg/G7Qnnhy" target="_blank"><img src="https://img.shields.io/badge/discord-online-brightgreen.svg" alt="Discord"/></a>
<a href="https://opencollective.com/nest#backer" target="_blank"><img src="https://opencollective.com/nest/backers/badge.svg" alt="Backers on Open Collective" /></a>
<a href="https://opencollective.com/nest#sponsor" target="_blank"><img src="https://opencollective.com/nest/sponsors/badge.svg" alt="Sponsors on Open Collective" /></a>
  <a href="https://paypal.me/kamilmysliwiec" target="_blank"><img src="https://img.shields.io/badge/Donate-PayPal-ff3f59.svg" alt="Donate us"/></a>
    <a href="https://opencollective.com/nest#sponsor"  target="_blank"><img src="https://img.shields.io/badge/Support%20us-Open%20Collective-41B883.svg" alt="Support us"></a>
  <a href="https://twitter.com/nestframework" target="_blank"><img src="https://img.shields.io/twitter/follow/nestframework.svg?style=social&label=Follow" alt="Follow us on Twitter"></a>
</p>
  <!--[![Backers on Open Collective](https://opencollective.com/nest/backers/badge.svg)](https://opencollective.com/nest#backer)
  [![Sponsors on Open Collective](https://opencollective.com/nest/sponsors/badge.svg)](https://opencollective.com/nest#sponsor)-->

## Description

[Nest](https://github.com/nestjs/nest) framework TypeScript starter repository.

## Project setup

```bash
$ npm install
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
`openssl rand -hex 32` and set it identically in both files. See CLAUDE.md
"`SVC_INTERNAL_TOKEN` rotation" for the rotation procedure.

## Required Postgres extensions

This service requires the following Postgres extensions enabled on every deployment (local, staging, prod). Each is enabled by a migration; you don't need to run anything manually, but DBAs reviewing the migration set should be aware:

| Extension | Required by | Migration that enables it |
|---|---|---|
| `pg_trgm` | `/platform/search` free-text search (trigram similarity) | `1780100000001-EnableTrigramAndCreatePlatformSearchIndexes.ts` |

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

**Note on env parsing:** the four numeric env vars above are parsed via `Number(...)` with a fallback default. An unparseable non-numeric value (e.g., `IMPERSONATION_INITIAL_DURATION_MIN=abc`) yields `NaN`, which propagates to an invalid `expiresAt` Date. Always set these to numeric values in deployment configs. Validation hardening is tracked as a follow-up.

### Platform Admin — System Health

The system-health board (`/platform/health`) requires:

- `HEALTH_REDIS_URL` — env var, defaults to `REDIS_URL`. Set explicitly in prod if you want ops/infra Redis isolated from product Redis.
- `eval-svc /readyz` must be reachable from svc's network namespace (used by the eval-svc probe).
- `vault /v1/sys/health` must be reachable from svc (no token required for that endpoint).
- svc's runtime user needs `DELETE` permission on `platform_health_transition` (for the daily retention cron).
- Runner workers must be running v0.X+ (process-level heartbeat) for the `runner-pool` row to be populated; older runners will show `down` because they don't write the Redis heartbeat.

### Platform Admin — Queue & worker health

The queue-health board (`/platform/queue-health`) shares `HEALTH_REDIS_URL` with System Health (no new Redis config) and adds three tunables:

- `QUEUE_HEALTH_WEDGE_THRESHOLD_SECONDS` (default `120`) — a worker counts as "wedged" when its current RUNNING flow_run has not beat within this many seconds. Lower = more aggressive detection; raise if you see false positives on slow components.
- `QUEUE_HEALTH_POLL_INTERVAL_MS` (default `5000`) — snapshot tick cadence. One tick per cluster runs (gated by a Redis leader lock).
- `QUEUE_HEALTH_COMPLETED_SCAN_CEILING` (default `500`) — maximum number of BullMQ completed jobs scanned per tick to compute the 1h completed window. When all scanned jobs fall inside the window, the UI shows `500+`.

Runner workers must include the `queue` field in their heartbeat payload (shipped 2026-05-23). Older workers without the field render `queue: —` until they redeploy.

### Platform Admin — Webhook deliverability

The webhook-deliverability board (`/platform/webhook-deliverability`) reads from the existing `webhook_deliveries` table and the `read` replica. No new env vars, no new Redis keys, no new domain events. Snapshot is built per-request; the client polls every 30 seconds.

Adding a new vendor to the User-Agent breakdown without a code release requires touching `svc/src/platform/webhook-deliverability/vendorMap.const.ts` — append one prefix → name pair and redeploy svc.

### Platform Admin — Connector vendor health

The connector vendor-health board (`/platform/connector-vendor-health`) reads from the existing `flow_run_vertex_results` table and the `read` replica. No new env vars, no new Redis keys, no new domain events. Snapshot is built per-request; the client polls every 30 seconds.

The `vendor` identifier on each row is derived from the manifest `componentId` at vertex execution time (e.g. `slack.postMessage` → `slack`). New connectors automatically appear in the rollup as soon as their first vertex completes — no code change needed.

### Platform Admin — Cost & usage rollup

The cost & usage board (`/platform/cost-usage`) composes (a) authoritative LLM spend from token-svc via the existing admin proxy, and (b) runner compute time from the local `flow_run_vertex_results` table on the `read` replica. token-svc returns per-org rollup over fixed 24h/7d windows from `GET /v1/admin/cost/cross-org-summary` (single conditional-aggregate over `usage_events`); svc outer-joins by orgId and left-joins svc `Organization` for display names. No new env vars, no new Redis keys, no new domain events, no new tables, no new indexes. Snapshot is built per-request; the client polls every 30 seconds.

## Performance monitoring

Distributed tracing is built in via OpenTelemetry + Jaeger, gated behind an env flag so it's off by default.

**Start Jaeger:**
```bash
docker compose --profile perf up -d jaeger
```

**Run svc with tracing on:**
```bash
OTEL_ENABLED=true npm run start:dev
```

**Open Jaeger UI:** http://localhost:16686

Select the `kf-svc` service to see all HTTP requests, TypeORM queries, BullMQ jobs, and Redis calls with exact durations. Sort traces by duration to find bottlenecks.

The `OTEL_EXPORTER_OTLP_ENDPOINT` env var overrides the default `http://localhost:4317` if Jaeger is running elsewhere.

## Compile and run the project

```bash
# development
$ npm run start

# watch mode
$ npm run start:dev

# production mode
$ npm run start:prod
```

## Run tests

```bash
# unit tests
$ npm run test

# e2e tests
$ npm run test:e2e

# test coverage
$ npm run test:cov
```

## Deployment

When you're ready to deploy your NestJS application to production, there are some key steps you can take to ensure it runs as efficiently as possible. Check out the [deployment documentation](https://docs.nestjs.com/deployment) for more information.

If you are looking for a cloud-based platform to deploy your NestJS application, check out [Mau](https://mau.nestjs.com), our official platform for deploying NestJS applications on AWS. Mau makes deployment straightforward and fast, requiring just a few simple steps:

```bash
$ npm install -g @nestjs/mau
$ mau deploy
```

With Mau, you can deploy your application in just a few clicks, allowing you to focus on building features rather than managing infrastructure.

## Resources

Check out a few resources that may come in handy when working with NestJS:

- Visit the [NestJS Documentation](https://docs.nestjs.com) to learn more about the framework.
- For questions and support, please visit our [Discord channel](https://discord.gg/G7Qnnhy).
- To dive deeper and get more hands-on experience, check out our official video [courses](https://courses.nestjs.com/).
- Deploy your application to AWS with the help of [NestJS Mau](https://mau.nestjs.com) in just a few clicks.
- Visualize your application graph and interact with the NestJS application in real-time using [NestJS Devtools](https://devtools.nestjs.com).
- Need help with your project (part-time to full-time)? Check out our official [enterprise support](https://enterprise.nestjs.com).
- To stay in the loop and get updates, follow us on [X](https://x.com/nestframework) and [LinkedIn](https://linkedin.com/company/nestjs).
- Looking for a job, or have a job to offer? Check out our official [Jobs board](https://jobs.nestjs.com).

## Support

Nest is an MIT-licensed open source project. It can grow thanks to the sponsors and support by the amazing backers. If you'd like to join them, please [read more here](https://docs.nestjs.com/support).

## Stay in touch

- Author - [Kamil Myśliwiec](https://twitter.com/kammysliwiec)
- Website - [https://nestjs.com](https://nestjs.com/)
- Twitter - [@nestframework](https://twitter.com/nestframework)

## License

Nest is [MIT licensed](https://github.com/nestjs/nest/blob/master/LICENSE).
