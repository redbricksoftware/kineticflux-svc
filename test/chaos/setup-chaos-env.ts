/**
 * CHAOS-tier env hygiene. Runs as the LAST `setupFiles` entry, after
 * `dotenv/config` and `test/setup-env-vars.ts`, so it gets the final word.
 *
 * Two jobs:
 *
 * 1. **Keep the developer's own services out of reach.** `.env` points
 *    DB_HOST/REDIS_URL/VAULT_ADDR at the real local Postgres :5432, Redis :6379
 *    and Vault :8200, and `dotenv` wins over `setup-env-vars.ts`'s `??=`
 *    defaults. A chaos spec that forgot to point itself at its own container
 *    would otherwise migrate — or take an outage against — infrastructure this
 *    tier does not own. Every such var is force-overridden here to a
 *    deliberately dead 127.0.0.1 port, so the failure is an immediate
 *    ECONNREFUSED rather than a silent hijack. Specs set the real values from
 *    their container handles BEFORE dynamically importing `app.module.js`.
 *
 * 2. **Undo the e2e tier's per-worker sharding.** `setup-env-vars.ts` appends a
 *    `_w<JEST_WORKER_ID>` suffix to DB_NAME for the parallel e2e tier. The chaos
 *    tier runs `maxWorkers: 1` against a database created by its own container
 *    under a fixed name, so the suffix is reverted here.
 *
 * Nothing in this file allocates anything — it only shapes `process.env`.
 */
import { CHAOS_PG_DB } from './helpers/chaosInfra.js';

/**
 * A port nothing can be listening on: 1 is privileged and unused, so a connect
 * attempt is refused instantly rather than hanging. Used as the "you forgot to
 * wire this up" sentinel for every external dependency.
 */
export const DEAD_PORT = 1;
export const DEAD_HOST = '127.0.0.1';

// --- Postgres -------------------------------------------------------------
// Reverts setup-env-vars.ts's `_wN` suffix and pins the name the chaos
// containers actually create. Still ends in `_test`, so assertTestDb's backstop
// stays satisfied.
process.env.DB_NAME = CHAOS_PG_DB;
process.env.DB_READ_NAME = CHAOS_PG_DB;
// Poisoned until a spec overrides it with its container's port.
process.env.DB_HOST = DEAD_HOST;
process.env.DB_PORT = String(DEAD_PORT);
delete process.env.DB_READ_HOST;
delete process.env.DB_READ_PORT;
delete process.env.DB_READ_USER;
delete process.env.DB_READ_PASSWORD;

// --- Redis ----------------------------------------------------------------
process.env.REDIS_URL = `redis://${DEAD_HOST}:${DEAD_PORT}`;

// --- Vault ----------------------------------------------------------------
// Dead by default: scenario 4 wants exactly this, and the other three must not
// touch the developer's Vault. RES-SVC-6 made both boot-time Vault hooks
// log-and-continue on a transport failure, so this does not break boot.
process.env.VAULT_ADDR = `http://${DEAD_HOST}:${DEAD_PORT}`;
process.env.VAULT_TOKEN = 'chaos-tier-unused-vault-token';
// A guaranteed-missing path so the dev auto-unsealer never picks up a real
// local vault-init artefact (same trick as test/global-setup-vault.ts).
process.env.KF_VAULT_INIT_FILE = '/var/empty/kf-chaos-no-vault-init-file';

// --- Downstream services --------------------------------------------------
// Unroutable hostnames, force-overridden over whatever `.env` supplies, so a
// chaos run can never reach the developer's token-svc :3001 / eval-svc :3002.
process.env.TOKEN_SVC_BASE_URL = 'http://token-svc.chaos.invalid';
process.env.EVAL_SVC_BASE_URL = 'http://eval-svc.chaos.invalid';

// --- Internal plane -------------------------------------------------------
// Fixed so specs can sign v2 internal-HMAC requests with `internalHmacHeaders`.
process.env.SVC_INTERNAL_TOKEN = 'chaos-internal-token-secret-for-testing';

// --- BullMQ ---------------------------------------------------------------
// The chaos Redis is private to this process, but a distinct prefix keeps the
// keyspace legible if someone attaches to the container mid-run.
process.env.BULL_QUEUE_PREFIX = 'bull:chaos';
