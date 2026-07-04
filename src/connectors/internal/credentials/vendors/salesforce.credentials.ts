import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * Credential shape for a Salesforce ConnectorInstance
 * (authType=SALESFORCE_USERPASS). loginUrl is non-sensitive (stitched in
 * from metadata); username/password/securityToken come from Vault.
 */
export interface ResolvedSalesforceCredentials {
  readonly loginUrl: string;
  readonly username: string;
  readonly password: string;
  readonly securityToken: string;
}

function materialiseSalesforce(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedSalesforceCredentials {
  const requireString = (field: 'username' | 'password' | 'securityToken'): string => {
    const v = parsed[field];
    if (typeof v !== 'string' || !v) {
      throw new BadRequestException(`Salesforce vault secret for ConnectorInstance ${connectorInstanceId} is missing or invalid ${field}`);
    }
    return v;
  };
  const meta = (instance.metadata ?? {}) as { loginUrl?: unknown };
  if (typeof meta.loginUrl !== 'string' || !meta.loginUrl) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.loginUrl is missing or not a string`);
  }
  return {
    loginUrl: meta.loginUrl,
    username: requireString('username'),
    password: requireString('password'),
    securityToken: requireString('securityToken'),
  };
}

export const salesforceEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.SALESFORCE_USERPASS,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.SALESFORCE_USERPASS, creds: materialiseSalesforce(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
];
