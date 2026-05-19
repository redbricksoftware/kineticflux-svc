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
 */
import { z } from 'zod';
import { resolve } from 'path';
import { pathToFileURL } from 'url';

const runnerDistDir = process.env.RUNNER_DIST_DIR;
if (!runnerDistDir) {
  throw new Error('RUNNER_DIST_DIR env var is required for adpStubComponent.mjs');
}

const { Component, defaultRegistry } = await import(
  pathToFileURL(resolve(runnerDistDir, 'engine/index.js')).href
);

class AdpStubComponent extends Component {
  static displayName = 'ADP Stub';
  static description = 'Test stub — resolves an ADP ConnectorInstance and reports the resolved clientId';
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
    if (!ctx.connectorInstanceResolver) {
      throw new Error('adp-stub requires ctx.connectorInstanceResolver');
    }
    const resolved = await ctx.connectorInstanceResolver(ctx.inputs.connector_instance_id);
    if (resolved.authType !== 'MTLS_OAUTH2') {
      throw new Error(`adp-stub: expected MTLS_OAUTH2, got ${resolved.authType}`);
    }
    return {
      matched: resolved.creds.clientId === ctx.inputs.expected_client_id,
      clientId: resolved.creds.clientId,
    };
  }
}

if (!defaultRegistry.has('adp-stub')) {
  defaultRegistry.register('adp-stub', AdpStubComponent);
}
