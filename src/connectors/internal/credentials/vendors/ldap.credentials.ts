import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry, MaterialiserDeps } from '../context.js';
import { requireFieldFromMerged } from '../helpers.js';

/**
 * Credential shape for an LDAP ConnectorInstance (authType=LDAP_BIND).
 *
 * Simple bind — the runner opens an `ldapts` Client against the url,
 * performs a simple bind with bindDN + bindPassword, runs the action, and
 * always unbinds in a finally block. No JIT token mint.
 *
 * url + bindDN come from instance.metadata (non-secret, type=text/url).
 * bindPassword comes from Vault (type=password).
 *
 * NOTE: The cloud runner targets PUBLICLY-REACHABLE LDAPS endpoints.
 * The SSRF guard in assertPublicHost (runner-side) and the svc-side guard at
 * egress (resolveCredentialsEnvelope → CredentialSsrfGuardService; CONNSAVE-SSRF)
 * block private hosts.
 *
 * Resolved envelope:
 * `{ authType: 'LDAP_BIND', creds: { url, bindDN, bindPassword } }`.
 * The bindPassword MUST NOT appear in any log or error message.
 */
export interface ResolvedLdapBindCredentials {
  readonly url: string;
  readonly bindDN: string;
  readonly bindPassword: string;
}

/**
 * Resolve an LDAP simple-bind ConnectorInstance (authType=LDAP_BIND).
 *
 * url + bindDN come from instance.metadata (type=text/url, non-secret).
 * bindPassword comes from the Vault payload (type=password, secret).
 *
 * No JIT token mint — bindPassword reaches the runner directly so it
 * can perform the LDAP bind itself. This follows the API_KEY / direct-
 * secret-pass-through pattern.
 *
 * SECURITY: bindPassword MUST NOT appear in any log or error message.
 * Use the `requireFieldFromMerged` helper which only records the field
 * key and storage location on failure.
 */
function materialiseLdapBind(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): ResolvedLdapBindCredentials {
  const schema = deps.connectorRegistry.getSchema('ldap');
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  const url = requireFieldFromMerged(connectorInstanceId, schema, merged, 'url');
  const bindDN = requireFieldFromMerged(connectorInstanceId, schema, merged, 'bindDN');
  const bindPassword = requireFieldFromMerged(connectorInstanceId, schema, merged, 'bindPassword');

  return { url, bindDN, bindPassword };
}

export const ldapEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.LDAP_BIND,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.LDAP_BIND, creds: materialiseLdapBind(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
];
