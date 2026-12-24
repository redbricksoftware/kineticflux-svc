import { BadRequestException } from '@nestjs/common';
import type { CredentialFieldDTO } from '@kineticflux/shared-dto/connectors/credential-schema.dto';
import { isCredsFieldRemoval } from './credsRemoval.util.js';
import { isVaultField } from './vaultField.util.js';

/** Body code of the refusal below. */
export const SECRET_REENTRY_REQUIRED = 'SECRET_REENTRY_REQUIRED';

/**
 * The credential fields that say who signs in and to what, but not where the request
 * goes. Every other field that is not a secret counts as part of the address (D70):
 * the field of a new vendor is one until somebody looked at it and adds it here. In a
 * path of the vendor's own host is fine; in the host name, as `region`, is not.
 */
export const NOT_AN_ADDRESS: ReadonlySet<string> = new Set([
  // Who signs in
  ...['accessKeyId', 'accountSid', 'apiId', 'apiKey', 'appId', 'appKey', 'bindDN', 'clientId', 'companyId', 'consumerKey', 'email', 'headerName', 'installationId', 'personalAccessTokenName', 'publicKey', 'role', 'tenantId', 'userId', 'username'],
  // How
  ...['apiVersion', 'authMode', 'authType', 'encrypt', 'forcePathStyle', 'grantedScopes', 'hostKeyFingerprint', 'platform', 'saslMechanism', 'scopes', 'secure', 'ssl'],
  // What it works on, at the same host
  ...['accountId', 'boxSubjectId', 'boxSubjectType', 'bucket', 'companyUuid', 'database', 'db', 'extensionId', 'httpPath', 'locationId', 'merchantId', 'orgId', 'organization', 'organizationId', 'personId', 'phoneNumberId'],
  ...['projectId', 'realmId', 'schema', 'siteContentUrl', 'spaceId', 'storeHash', 'vhost', 'wabaId', 'warehouse'],
  // Written by svc, about the sign-in
  ...['hasRefreshToken', 'oauthAccountId', 'signInEndsAt', 'signInRefusedAt', 'siteName', 'tenantName'],
]);

export function isAddressField(field: Pick<CredentialFieldDTO, 'key' | 'type'>): boolean {
  return !isVaultField(field) && (field.type === 'url' || !NOT_AN_ADDRESS.has(field.key));
}

/** Those that URL does not leave out itself. */
const DEFAULT_PORTS: Readonly<Record<string, string>> = { 'ldap:': '389', 'ldaps:': '636' };

/** One spelling for each address. What could be read in two ways stays as it is, and so counts as another address. */
function spelling(key: string, value: unknown): string {
  if (value === undefined || isCredsFieldRemoval(value)) return '';
  if (typeof value !== 'string' && typeof value !== 'number') return JSON.stringify(value);
  const text = String(value).trim();
  if (key === 'brokers') {
    return text
      .split(',')
      .map((b) => spelling('', b))
      .filter(Boolean)
      .sort()
      .join(',');
  }
  if (/[?#@\\\s]/.test(text)) return text;
  const scheme = /^[a-z][a-z0-9+.-]*(?=:\/\/)/i.exec(text)?.[0].toLowerCase();
  // Without a scheme https is meant; a port written there may belong to another protocol, so it stays.
  if (!scheme && /:443(\/|$)/.test(text)) return text.toLowerCase();
  const url = URL.parse(scheme ? text : `https://${text}`);
  if (!url) return text;
  // A number is an IPv4 address to URL, in more than one spelling: `123456` and `0361100`. As a subdomain or an account they are two (svc-994-02).
  const writtenHost = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\.?([:/].*)?$/, '');
  if (/^[\d.]+$/.test(url.hostname) && writtenHost !== url.hostname) return text;
  const port = url.port === DEFAULT_PORTS[url.protocol] ? '' : url.port;
  return `${url.protocol}//${url.hostname.toLowerCase().replace(/\.$/, '')}${port && `:${port}`}${url.pathname.replace(/\/+$/, '')}`;
}

export interface StoredCredentials {
  metadata: Record<string, unknown>;
  vault: Record<string, unknown>;
}

/** Which parts of the address differ between two sets of metadata, for the fields of the vendor's form (`null`: it has none). */
export function changedAddress(fields: ReadonlyMap<string, CredentialFieldDTO> | null, before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => {
    const field = fields?.get(key);
    if (field ? !isAddressField(field) : NOT_AN_ADDRESS.has(key)) return false;
    return spelling(key, before[key]) !== spelling(key, after[key]);
  });
}

/**
 * A stored secret goes only to the address it was entered for (D70). Who may edit a
 * connection need not be allowed to read its secret, and could otherwise have it sent
 * to a server of his own. So with another address each secret has to be in the request:
 * throws and names those that would be taken from the store.
 *
 * `next.vault` holds what the connection will use from now on, `supplied` what the
 * caller sent. Returns whether the address changed.
 */
export function assertSecretsForNewAddress(fields: ReadonlyMap<string, CredentialFieldDTO> | null, stored: StoredCredentials, next: StoredCredentials, supplied: Record<string, unknown>, madeByOAuth: boolean): boolean {
  // An older row can hold the address in Vault, and that one is in use.
  const changed = changedAddress(fields, stored.metadata, next.metadata).filter((key) => !Object.hasOwn(stored.vault, key) || changedAddress(fields, { [key]: stored.vault[key] }, { [key]: next.metadata[key] }).length > 0);
  if (changed.length === 0) return false;
  const isSecret = (key: string): boolean => {
    const field = fields?.get(key);
    return field === undefined || isVaultField(field);
  };
  const kept = Object.entries(stored.vault)
    .filter(([key, value]) => isSecret(key) && !isCredsFieldRemoval(value) && Object.hasOwn(next.vault, key) && supplied[key] === undefined)
    .map(([key]) => key);
  if (kept.length === 0) return true;
  // What svc keeps beside the fields of the form, such as a token's scope, nobody can enter.
  const declared = kept.filter((key) => fields?.has(key));
  const required = declared.length > 0 ? declared : kept;
  throw new BadRequestException({
    code: SECRET_REENTRY_REQUIRED,
    message: madeByOAuth ? `The address of this connection changed (${changed.join(', ')}). Connect it again to use the new address.` : `The address of this connection changed (${changed.join(', ')}). Enter its credentials again: ${required.join(', ')}.`,
    changedFields: changed,
    requiredFields: required,
    reconnect: madeByOAuth,
    errors: required.map((property) => ({ property, constraints: { reentry: `${property} must be entered again for the new address` } })),
  });
}
