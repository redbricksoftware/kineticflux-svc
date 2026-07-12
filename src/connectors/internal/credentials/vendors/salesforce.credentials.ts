import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * Credential shape for a Salesforce ConnectorInstance
 * (authType=SALESFORCE_CLIENT_CREDENTIALS). myDomainUrl + consumerKey are
 * non-sensitive (stitched in from metadata); consumerSecret comes from Vault.
 */
export interface ResolvedSalesforceCredentials {
  readonly myDomainUrl: string;
  readonly consumerKey: string;
  readonly consumerSecret: string;
}

function materialiseSalesforce(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedSalesforceCredentials {
  const meta = (instance.metadata ?? {}) as { myDomainUrl?: unknown; consumerKey?: unknown };
  if (typeof meta.myDomainUrl !== 'string' || !meta.myDomainUrl) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.myDomainUrl is missing or not a string`);
  }
  if (typeof meta.consumerKey !== 'string' || !meta.consumerKey) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.consumerKey is missing or not a string`);
  }
  const consumerSecret = parsed['consumerSecret'];
  if (typeof consumerSecret !== 'string' || !consumerSecret) {
    throw new BadRequestException(`Salesforce vault secret for ConnectorInstance ${connectorInstanceId} is missing or invalid consumerSecret`);
  }
  return { myDomainUrl: meta.myDomainUrl, consumerKey: meta.consumerKey, consumerSecret };
}

export const salesforceEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.SALESFORCE_CLIENT_CREDENTIALS,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.SALESFORCE_CLIENT_CREDENTIALS, creds: materialiseSalesforce(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
];
