// Registers a stub `adp-stub` component into the runner's defaultRegistry so
// the credentialFlow e2e can drive a flow run end-to-end without nock'ing the
// real ADP API.  Mirrors `echoComponent.ts`; loaded via --import into the
// spawned runner worker BEFORE it starts pulling jobs.
//
// The stub declares `Input.connectorInstance({ vendor: 'adp' })` to mirror
// production ADP components, calls `ctx.connectorInstanceResolver` to resolve
// the bound instance, and emits `{ matched, clientId }` so the test can assert
// the full pipeline (worker → svc /internal/...resolved-credentials → vault
// decrypt → MTLS_OAUTH2 envelope) delivered the saved creds intact.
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

class AdpStubComponent extends Component<AdpStubInputs, AdpStubOutputs> {
  static displayName = 'ADP Stub';
  static description = 'Test stub — resolves an ADP ConnectorInstance and reports the resolved clientId';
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
    if (!ctx.connectorInstanceResolver) {
      throw new Error('adp-stub requires ctx.connectorInstanceResolver');
    }
    const resolved = await ctx.connectorInstanceResolver(ctx.inputs.connector_instance_id);
    if (resolved.authType !== 'MTLS_OAUTH2') {
      throw new Error(`adp-stub: expected MTLS_OAUTH2, got ${resolved.authType}`);
    }
    const creds = resolved.creds as { clientId: string };
    return {
      matched: creds.clientId === ctx.inputs.expected_client_id,
      clientId: creds.clientId,
    };
  }
}

if (!defaultRegistry.has('adp-stub')) {
  defaultRegistry.register('adp-stub', AdpStubComponent);
}
