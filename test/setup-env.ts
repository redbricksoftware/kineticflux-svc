// E2E test setup — the shared env-var defaults PLUS the nock-based cloud-IMDS
// suppressors that ONLY the e2e tier needs.
//
// Why the split (./setup-env-vars.ts holds the env defaults): nock patches
// Node's `http`, which corrupts testcontainers' dockerode image-pull stream and
// surfaces as `write EPIPE`. The int tier (jest-integration.cjs) spins
// GenericContainers, so it loads setup-env-vars.ts directly and must stay
// nock-free. Only e2e suites call nock.disableNetConnect, so only the e2e tier
// needs the IMDS suppressors below. Imported first so the env is populated before
// any test-file import resolves (app.module reads env at decorator/import time).
import './setup-env-vars.js';

// ---------------------------------------------------------------------------
// Persistent nock interceptors for cloud metadata probes (Snowflake SDK).
//
// The Snowflake SDK's detectPlatforms probes ALL THREE cloud IMDS endpoints
// at import time (169.254.169.254 for AWS/Azure, metadata.google.internal for
// GCP). Env var suppression doesn't help — the SDK uses its own HTTP client.
// When nock.disableNetConnect() is active, these probes throw
// NetConnectNotAllowedError and crash the current test suite.
//
// Fix: persistent nock interceptors that return empty responses so probes
// complete gracefully. nock.cleanAll() is wrapped to re-register them after
// each suite's teardown.
// ---------------------------------------------------------------------------
import nock from 'nock';
import { installBillingStandIn } from './helpers/billingStandIn.js';

const IMDS_INTERCEPTORS = () => {
  // AWS/Azure IMDS (169.254.169.254).
  nock('http://169.254.169.254').persist().put('/latest/api/token').reply(400, '');
  nock('http://169.254.169.254').persist().get('/latest/dynamic/instance-identity/document').reply(404, '');
  nock('http://169.254.169.254').persist().get('/metadata/instance').reply(404, '');
  nock('http://169.254.169.254').persist().get(/.*/).reply(404, '');
  // GCP metadata server.
  nock('http://metadata.google.internal').persist().get('/').reply(200, '', {});
  nock('http://metadata.google.internal').persist().get(/.*/).reply(404, '');
};
// Install them immediately.
IMDS_INTERCEPTORS();
installBillingStandIn();

// Wrap nock.cleanAll() to re-register both after each clean.
// Individual suites call nock.cleanAll() to reset their own interceptors,
// but the IMDS suppressors must survive to prevent cross-suite crashes, and the
// credit gate needs an answer in every test.
const originalCleanAll = nock.cleanAll;
(nock as typeof nock & { cleanAll: typeof nock.cleanAll }).cleanAll = function wrappedCleanAll() {
  originalCleanAll();
  IMDS_INTERCEPTORS();
  installBillingStandIn();
};
