/**
 * ESM fixture loaded via --import into the runner worker process.
 * Registers an 'adp-stub' component into the runner's defaultRegistry.
 *
 * IMPORTANT: must import from the runner's OWN dist path, not from
 * '@kineticflux/runner' (svc's node_modules copy is a different module
 * instance and its `defaultRegistry` is a different Map). The spawnWorker
 * helper sets RUNNER_DIST_DIR before spawning the child.
 *
 * Mirrors `echoComponent.mjs`. See `adpStubComponent.ts` for the TS source.
 *
 * Post-SEC-ADP (2026-06-05): `resolved-credentials` intentionally refuses
 * MTLS_OAUTH2 — ADP cert/key/clientSecret never leave svc (they're used
 * server-side by the mTLS egress proxy). This stub therefore mirrors the REAL
 * `adp.adp_api_request` component's transport: it POSTs a request spec to
 * `/internal/connector-instances/:id/adp-request` (v2-HMAC-signed, same as
 * runner/src/worker/hmacSigner.ts + connectors/adp/_proxyClient.ts) and reports
 * the `clientId` field ADP's (nocked) response echoes back — proving the saved
 * creds round-tripped through Vault -> svc mint -> ADP resource call intact.
 */
import { z } from 'zod';
import { resolve } from 'path';
import { pathToFileURL } from 'url';
import { createHash, createHmac, randomBytes } from 'crypto';

const runnerDistDir = process.env.RUNNER_DIST_DIR;
if (!runnerDistDir) {
  throw new Error('RUNNER_DIST_DIR env var is required for adpStubComponent.mjs');
}

const { Component, defaultRegistry } = await import(
  pathToFileURL(resolve(runnerDistDir, 'engine/index.js')).href
);

/** Mirrors runner/src/worker/hmacSigner.ts buildHmacHeaders (v2 canonical form). */
function buildInternalHmacHeaders(secret, method, path, body) {
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString('hex');
  const bodyHash = createHash('sha256').update(body).digest('hex');
  const sig = createHmac('sha256', secret).update(`${method}\n${path}\n${ts}\n${nonce}\n${bodyHash}`).digest('hex');
  return {
    Authorization: `Bearer ${secret}`,
    'X-Internal-Timestamp': ts,
    'X-Internal-Nonce': nonce,
    'X-Internal-Sig-Version': '2',
    'X-Internal-Signature': sig,
  };
}

class AdpStubComponent extends Component {
  static displayName = 'ADP Stub';
  static description = 'Test stub — drives an ADP request through the mTLS egress proxy and reports the resolved clientId';
  static category = 'utility';
  static icon = 'check';
  static inputs = [
    { name: 'connector_instance_id', type: 'string' },
    { name: 'expected_client_id', type: 'string' },
  ];
  static outputs = [
    { name: 'matched', type: 'boolean' },
    { name: 'clientId', type: 'string' },
  ];
  static inputSchema = z.object({
    connector_instance_id: z.string(),
    expected_client_id: z.string(),
  });
  static outputSchema = z.object({
    matched: z.boolean(),
    clientId: z.string(),
  });

  async build(ctx) {
    const svcUrl = (process.env.SVC_INTERNAL_URL ?? 'http://localhost:3000').replace(/\/$/, '');
    const token = process.env.SVC_INTERNAL_TOKEN ?? '';
    const path = `/internal/connector-instances/${encodeURIComponent(ctx.inputs.connector_instance_id)}/adp-request`;
    const bodyStr = JSON.stringify({ method: 'GET', path: '/hr/v2/worker-demo' });

    const res = await fetch(`${svcUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-KF-Run-Id': ctx.flowRunId,
        ...buildInternalHmacHeaders(token, 'POST', path, bodyStr),
      },
      body: bodyStr,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '(no body)');
      throw new Error(`adp-stub: adp-request proxy returned ${res.status}: ${text}`);
    }
    const envelope = await res.json();
    if (envelope.statusCode < 200 || envelope.statusCode >= 300) {
      throw new Error(`adp-stub: ADP resource call returned ${envelope.statusCode}`);
    }
    const clientId = envelope.body?.clientId;
    return {
      matched: clientId === ctx.inputs.expected_client_id,
      clientId: clientId ?? '',
    };
  }
}

if (!defaultRegistry.has('adp-stub')) {
  defaultRegistry.register('adp-stub', AdpStubComponent);
}
