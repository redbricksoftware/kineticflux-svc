import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * Credential shape for a ConnectWise ConnectorInstance (authType=API_KEY,
 * vendor='connectwise'). clientId / publicKey / privateKey are password-typed
 * (Vault); companyId and siteUrl are text-typed (non-secret, instance.metadata).
 * siteUrl is a bare hostname (e.g. api-na.myconnectwise.net), not a full URL.
 */
export interface ResolvedConnectwiseCredentials {
  readonly clientId: string;
  readonly companyId: string;
  readonly publicKey: string;
  readonly privateKey: string;
  readonly siteUrl: string;
}

function materialiseConnectwise(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedConnectwiseCredentials {
  // clientId, publicKey, privateKey are password-typed (Vault).
  // companyId and siteUrl are text-typed (non-secret, metadata).
  // Merge defensively; Vault wins on any collision.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
  const clientId = merged.clientId;
  const companyId = merged.companyId;
  const publicKey = merged.publicKey;
  const privateKey = merged.privateKey;
  const siteUrl = merged.siteUrl;
  if (typeof clientId !== 'string' || !clientId) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing clientId`);
  }
  if (typeof companyId !== 'string' || !companyId) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.companyId is missing or not a string`);
  }
  if (typeof publicKey !== 'string' || !publicKey) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing publicKey`);
  }
  if (typeof privateKey !== 'string' || !privateKey) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing privateKey`);
  }
  if (typeof siteUrl !== 'string' || !siteUrl) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.siteUrl is missing or not a string`);
  }
  return { clientId, companyId, publicKey, privateKey, siteUrl };
}

export const connectwiseEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.API_KEY,
    vendor: 'connectwise',
    materialise: (ctx) => ({ vendor: 'connectwise', authType: ConnectorAuthTypeENUM.API_KEY, creds: materialiseConnectwise(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
];
