// Test ENV defaults — shared by the e2e tier (via setup-env.ts) and the int
// tier (jest-integration.cjs loads this directly). Pure `process.env` defaults
// only: NO nock. nock patches Node's `http`, which corrupts testcontainers'
// dockerode streaming (image pull) and surfaces as `write EPIPE` — so the int
// tier, whose specs spin GenericContainers, must NOT load the nock IMDS
// suppressors (those exist only for e2e suites that call disableNetConnect).
//
// Runs ONCE per test file, BEFORE any import in the test file resolves — the
// only place to set env early enough for app.module.ts's
// `process.env.DB_HOST ?? 'localhost'` reads (which happen at decorator
// evaluation, i.e. import time).
//
// Loaded first (ES imports hoist): assertTestDb defaults an unset DB_NAME to the
// test DB and throws if pointed at a non-*_test database — a hard backstop for a
// direct `jest --config …` that bypasses the npm script's DB_NAME injection. The
// prior `dotenv/config` setupFiles entry has already populated process.env by the
// time this module evaluates.
import './helpers/assertTestDb.js';

process.env.JWT_ACCESS_SECRET ??= 'e2e-access-secret-with-enough-entropy-for-prod-check';
process.env.JWT_REFRESH_SECRET ??= 'e2e-refresh-secret-with-enough-entropy-for-prod-check';
process.env.REDIS_URL ??= 'redis://localhost:6379';
// DB_HOST/DB_PORT/etc. all default to localhost/5432/postgres in app.module.ts —
// matches the local dev DB the pre-flight requires running.
// token-svc proxy module (svc/src/token-svc/) — see spec §5.1.
// Tests mock outbound calls with `nock` against TOKEN_SVC_BASE_URL, so the
// host string only needs to be a valid URL — it never hits a real service.
process.env.TOKEN_SVC_BASE_URL ??= 'http://token-svc.test';
process.env.TOKEN_SVC_ADMIN_KEY ??= 'admin-test-key-with-enough-entropy-for-prod-check';
process.env.TOKEN_SVC_USE_PER_ORG_KEYS ??= 'false';
process.env.TOKEN_SVC_TIMEOUT_MS ??= '10000';
// Pro-service webhook encryption key — 32-byte hex. In dev/CI, .env provides
// the real key; this fallback is only for isolated unit/e2e runs without .env.
process.env.PRO_SERVICE_WEBHOOK_KEY ??= 'a'.repeat(64);
// Isolate e2e tests from the local dev server by using a dedicated Redis stream
// namespace. Without this, a running dev svc instance would race the test
// consumer for events on the shared `kf:run-events` stream, causing events to be
// delivered to the wrong consumer and test assertions to time out.
process.env.RUN_EVENTS_STREAM_KEY ??= 'kf:run-events:e2e-test';
process.env.RUN_EVENTS_CONSUMER_GROUP ??= 'vertex-results-persistence:e2e-test';
process.env.RUN_EVENTS_DLQ_STREAM_KEY ??= 'kf:run-events:dlq:e2e-test';
// Run-events metering consumer subsystem OFF by default for every suite that
// boots AppModule. Most e2e/int suites are route/HTTP tests that never assert
// metering; with the read loop + reconciler live, a cross-suite-leaked usage
// entry / DB orphan gets POSTed to a nock-disabled token-svc and surfaces as an
// async NetConnect rejection that crashes whichever suite is running (flaked on
// budget.e2e, then forecasting-ui.e2e). The two producer suites that DO assert
// the consumer path (run-cost*, run-cost-fallback) flip this to 'true' in their
// own beforeAll before app.init() and delete it in afterAll. See
// runEvents.constants.isRunEventsConsumerEnabled.
process.env.RUN_EVENTS_CONSUMER_ENABLED ??= 'false';
// eval-svc proxy module (svc/src/eval-svc/) — tests mock outbound calls with nock.
process.env.EVAL_SVC_BASE_URL ??= 'http://eval-svc.test';
process.env.EVAL_INTERNAL_TOKEN ??= 'eval-internal-test-token-with-enough-entropy';

// ---------------------------------------------------------------------------
// Cloud SDK credential-probe suppression (Class A pollution fix).
//
// AWS SDK v3, Azure SDK, and GCP SDK walk the credential provider chain at
// request time. On a dev machine with no cloud config, AWS v3 probes the
// instance-metadata endpoint (169.254.169.254) and the STS endpoint
// (us-east-2.signin.aws.amazon.com). GCP probes metadata.google.internal.
// These fire-and-forget probes race against test suites and, when nock
// disables net-connect, produce unhandled-rejection NetConnectNotAllowedError
// that crashes whichever suite is running at that instant.
//
// Setting dummy credential env vars eliminates the probe:
//  AWS: AWS_EC2_METADATA_DISABLED=true plus dummy static credentials so the
//       SDK never walks the provider chain past the env-vars provider.
//  GCP: GCLOUD_PROJECT + GOOGLE_APPLICATION_CREDENTIALS (non-existent path)
//       tell the ADC stack not to probe the metadata server.
//  Azure: AZURE_TENANT_ID/CLIENT_ID/CLIENT_SECRET provide dummy SP creds so
//         DefaultAzureCredential doesn't fall through to managed-identity.
// ---------------------------------------------------------------------------
process.env.AWS_EC2_METADATA_DISABLED ??= 'true';
process.env.AWS_ACCESS_KEY_ID ??= 'test-aws-access-key-id';
process.env.AWS_SECRET_ACCESS_KEY ??= 'test-aws-secret-access-key';
process.env.AWS_REGION ??= 'us-east-1';
process.env.GCLOUD_PROJECT ??= 'kineticflux-test';
// A non-existent path prevents the file credential provider from loading while
// still satisfying the "GOOGLE_APPLICATION_CREDENTIALS is set" check that
// prevents the metadata-server probe.
process.env.GOOGLE_APPLICATION_CREDENTIALS ??= '/dev/null/nonexistent-credentials.json';
process.env.AZURE_TENANT_ID ??= 'test-azure-tenant-id';
process.env.AZURE_CLIENT_ID ??= 'test-azure-client-id';
process.env.AZURE_CLIENT_SECRET ??= 'test-azure-client-secret';
