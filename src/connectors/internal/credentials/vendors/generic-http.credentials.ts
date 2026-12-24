import { BadRequestException } from '@nestjs/common';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import { TransientMintError } from '../../mintErrorClassifier.js';
import type { MaterialiserDeps } from '../context.js';
import { throwClassifiedMintError } from '../helpers.js';

/**
 * Generic HTTP — five resolved shapes, one per authType. The component picks
 * the right one off the discriminated envelope.
 */
export interface ResolvedGenericHttpBearerCredentials {
  readonly token: string;
}
export interface ResolvedGenericHttpBasicCredentials {
  readonly username: string;
  readonly password: string;
}
export interface ResolvedGenericHttpApiKeyCredentials {
  readonly headerName: string;
  readonly value: string;
}
/**
 * generic_http (BYO) OAuth2 client-credentials envelope.
 *
 * svc mints the token JIT at resolve-time against the user-supplied tokenUrl
 * (see `materialiseGenericHttpOAuth2` + `GenericHttpTokenService`) and forwards
 * ONLY the short-lived `accessToken`. clientId / clientSecret / tokenUrl /
 * scopes STAY IN SVC (Vault + metadata) — the runner used to mint the token
 * itself with the forwarded secret, but none of that material crosses the
 * boundary anymore.
 */
export interface ResolvedGenericHttpOAuth2ClientCredentialsCredentials {
  readonly accessToken: string;
}

export function materialiseGenericHttpBearer(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedGenericHttpBearerCredentials {
  const token = parsed.token;
  if (typeof token !== 'string' || !token) {
    throw new BadRequestException(`generic_http BEARER vault secret for ConnectorInstance ${connectorInstanceId} is missing token`);
  }
  return { token };
}

export function materialiseGenericHttpBasic(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedGenericHttpBasicCredentials {
  const username = parsed.username;
  const password = parsed.password;
  if (typeof username !== 'string' || !username) {
    throw new BadRequestException(`generic_http BASIC vault secret for ConnectorInstance ${connectorInstanceId} is missing username`);
  }
  if (typeof password !== 'string' || !password) {
    throw new BadRequestException(`generic_http BASIC vault secret for ConnectorInstance ${connectorInstanceId} is missing password`);
  }
  return { username, password };
}

export function materialiseGenericHttpApiKey(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedGenericHttpApiKeyCredentials {
  const value = parsed.value;
  if (typeof value !== 'string' || !value) {
    throw new BadRequestException(`generic_http API_KEY vault secret for ConnectorInstance ${connectorInstanceId} is missing value`);
  }
  const meta = (instance.metadata ?? {}) as { headerName?: unknown };
  if (typeof meta.headerName !== 'string' || !meta.headerName) {
    throw new BadRequestException(`generic_http API_KEY ConnectorInstance ${connectorInstanceId} metadata.headerName is missing or not a string`);
  }
  return { headerName: meta.headerName, value };
}

export async function materialiseGenericHttpOAuth2(
  connectorInstanceId: string,
  instance: ConnectorInstance,
  parsed: Record<string, unknown>,
  deps: MaterialiserDeps,
): Promise<{ creds: ResolvedGenericHttpOAuth2ClientCredentialsCredentials; expiresAt?: string }> {
  const clientId = parsed.clientId;
  const clientSecret = parsed.clientSecret;
  if (typeof clientId !== 'string' || !clientId) {
    throw new BadRequestException(`generic_http OAUTH2_CLIENT_CREDENTIALS vault secret for ConnectorInstance ${connectorInstanceId} is missing clientId`);
  }
  if (typeof clientSecret !== 'string' || !clientSecret) {
    throw new BadRequestException(`generic_http OAUTH2_CLIENT_CREDENTIALS vault secret for ConnectorInstance ${connectorInstanceId} is missing clientSecret`);
  }
  const meta = (instance.metadata ?? {}) as { tokenUrl?: unknown; scopes?: unknown };
  if (typeof meta.tokenUrl !== 'string' || !meta.tokenUrl) {
    throw new BadRequestException(`generic_http OAUTH2_CLIENT_CREDENTIALS ConnectorInstance ${connectorInstanceId} metadata.tokenUrl is missing or not a string`);
  }
  const scopes = typeof meta.scopes === 'string' && meta.scopes ? meta.scopes : undefined;

  // svc mints the token JIT so the clientSecret never reaches the runner.
  // The user-supplied tokenUrl is SSRF-guarded inside the service before any
  // network egress. The resolved envelope carries only the short-lived token.
  const { accessToken, expiresAt } = await deps.genericHttpToken.mintClientCredentials({ clientId, clientSecret, tokenUrl: meta.tokenUrl, scopes }).catch((err: unknown) => {
    // An address that is down for now is no fault of the connection.
    if (err instanceof TransientMintError) throwClassifiedMintError('generic_http', connectorInstanceId, err);
    throw err;
  });
  return { creds: { accessToken }, ...(expiresAt ? { expiresAt: expiresAt.toISOString() } : {}) };
}
