import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';
import { readMetadataString, requireFieldFromMerged } from '../helpers.js';
import { DEFAULT_ADP_REGION } from '../../adpRegions.js';

/** The runner signs in to ADP with these, and sends the requests. svc only keeps them. */
export interface ResolvedAdpCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly certificatePem: string;
  readonly privateKeyPem: string;
  readonly privateKeyPassphrase?: string;
  readonly region: string;
}

function materialiseAdp(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): ResolvedAdpCredentials {
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
  const schema = deps.connectorRegistry.getSchema('adp');
  const required = (key: string): string => requireFieldFromMerged(connectorInstanceId, schema, merged, key);
  const passphrase = merged['privateKeyPassphrase'];
  return {
    clientId: required('clientId'),
    clientSecret: required('clientSecret'),
    certificatePem: required('certificatePem'),
    privateKeyPem: required('privateKeyPem'),
    ...(typeof passphrase === 'string' && passphrase !== '' ? { privateKeyPassphrase: passphrase } : {}),
    region: readMetadataString(instance.metadata, 'region') ?? DEFAULT_ADP_REGION,
  };
}

export const adpEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.MTLS_OAUTH2,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.MTLS_OAUTH2, creds: materialiseAdp(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
];
