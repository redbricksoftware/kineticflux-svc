import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * SMTP credentials. Five-field generic-server shape: host/port/secure/username
 * are non-sensitive and live on ConnectorInstance.metadata; password is the
 * single Vault-backed secret. port is coerced to Number and secure to Boolean
 * at materialise time (the form stores them as strings). Phase 4.
 */
export interface ResolvedSmtpCredentials {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly username: string;
  readonly password: string;
}

function materialiseSmtp(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedSmtpCredentials {
  // host/port/secure/username are non-sensitive — live on instance.metadata.
  // password is type='password' — lives in Vault. Merge defensively; Vault
  // wins on any (defensive) overlap. Mirrors materialiseTwilio's pattern.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  if (typeof merged.host !== 'string' || !merged.host) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.host is missing or not a string`);
  }
  // port arrives as a string from the form ("465", "587") — coerce to Number.
  const rawPort = merged.port;
  const port = typeof rawPort === 'number' ? rawPort : Number(rawPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.port is missing or not a valid port number`);
  }
  // secure arrives as a string "true"/"false" from the form — coerce to Boolean.
  const rawSecure = merged.secure;
  let secure: boolean;
  if (typeof rawSecure === 'boolean') {
    secure = rawSecure;
  } else if (rawSecure === 'true') {
    secure = true;
  } else if (rawSecure === 'false') {
    secure = false;
  } else {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.secure is missing or not a boolean`);
  }
  if (typeof merged.username !== 'string' || !merged.username) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.username is missing or not a string`);
  }
  if (typeof merged.password !== 'string' || !merged.password) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing password`);
  }
  return { host: merged.host, port, secure, username: merged.username, password: merged.password };
}

export const smtpEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.SMTP,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.SMTP, creds: materialiseSmtp(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
];
