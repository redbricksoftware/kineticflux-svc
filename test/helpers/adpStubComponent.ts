// Registers a stub `adp-stub` component into the runner's defaultRegistry so
// the credentialFlow e2e can drive a flow run end-to-end without hitting the
// real ADP API (nocked instead). Mirrors `echoComponent.ts`; loaded via
// --import into the spawned runner worker BEFORE it starts pulling jobs.
//
// Post-SEC-ADP (2026-06-05): `resolved-credentials` intentionally refuses
// MTLS_OAUTH2 — ADP cert/key/clientSecret never leave svc (they're used
// server-side by the mTLS egress proxy). This stub therefore mirrors the REAL
// `adp.adp_api_request` component's transport: it POSTs a request spec to
// `/internal/connector-instances/:id/adp-request` (v2-HMAC-signed, same as
// runner/src/worker/hmacSigner.ts + connectors/adp/_proxyClient.ts) and reports
// the `clientId` field ADP's (nocked) response echoes back — proving the saved
// creds round-tripped through Vault -> svc mint -> ADP resource call intact.
//
// NOTE: this file is a typed reference only — the runner worker child process
// actually loads `adpStubComponent.mjs` (plain JS, resolves the runner's dist
// directly to share `defaultRegistry` with the spawned CLI). Keep both in sync.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { Component, defaultRegistry, type RunContext } from '@kineticflux/runner';

interface AdpStubInputs {
  connector_instance_id: string;
  expected_client_id: string;
}

interface AdpStubOutputs {
  matched: boolean;
  clientId: string;
}

interface AdpProxyEnvelope {
  statusCode: number;
  body?: { clientId?: string };
}

/** Mirrors runner/src/worker/hmacSigner.ts buildHmacHeaders (v2 canonical form). */
function buildInternalHmacHeaders(secret: string, method: string, path: string, body: string): Record<string, string> {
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

class AdpStubComponent extends Component<AdpStubInputs, AdpStubOutputs> {
  static displayName = 'ADP Stub';
  static description = 'Test stub — drives an ADP request through the mTLS egress proxy and reports the resolved clientId';
  static category = 'utility';
  static icon = 'check';
  static inputs = [
    { name: 'connector_instance_id', type: 'string' as const },
    { name: 'expected_client_id', type: 'string' as const },
  ];
  static outputs = [
    { name: 'matched', type: 'boolean' as const },
    { name: 'clientId', type: 'string' as const },
  ];
  static inputSchema = z.object({
    connector_instance_id: z.string(),
    expected_client_id: z.string(),
  });
  static outputSchema = z.object({
    matched: z.boolean(),
    clientId: z.string(),
  });

  async build(ctx: RunContext<AdpStubInputs>): Promise<AdpStubOutputs> {
    const svcUrl = (process.env['SVC_INTERNAL_URL'] ?? 'http://localhost:3000').replace(/\/$/, '');
    const token = process.env['SVC_INTERNAL_TOKEN'] ?? '';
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
      throw new Error(`adp-stub: adp-request proxy returned ${res.status}`);
    }
    const envelope = (await res.json()) as AdpProxyEnvelope;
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
