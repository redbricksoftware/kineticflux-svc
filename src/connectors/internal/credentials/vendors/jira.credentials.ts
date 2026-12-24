import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserDeps, MaterialiserEntry, RenewingMaterialiseContext } from '../context.js';
import { readMetadataString, requireFieldFromMerged } from '../helpers.js';
import { hasAppOf, refreshedAccessToken } from '../refreshedAccessToken.js';

/**
 * Jira API Token credentials (authType=JIRA_API_TOKEN). Three-field envelope:
 * domain (e.g. mycompany.atlassian.net) is non-secret (lives on instance.metadata);
 * email is non-secret (lives on instance.metadata); apiToken is the Vault-backed
 * secret. Mirrors JiraApiTokenCredentialsDTO in shared-dto.
 */
export interface ResolvedJiraApiTokenCredentials {
  readonly domain: string;
  readonly email: string;
  readonly apiToken: string;
}

/**
 * Jira OAuth2 credentials (authType=JIRA_OAUTH2). Two-field envelope:
 * cloudId is non-secret (UUID, lives on instance.metadata from the
 * accessible-resources endpoint); accessToken is the short-lived (~1 hour)
 * OAuth2 bearer token svc refreshes JIT at resolve time.
 *
 * `refreshToken` STAYS IN SVC (Vault) — it is never forwarded to the runner or to
 * on-prem agents. It is a long-lived rolling credential that svc alone consumes
 * (and rotates) in `materialiseJiraOAuth2`; the runner reads only `accessToken`,
 * so forwarding it only widened the blast radius of a runner memory disclosure
 * (SVC-SEC-190 / RUN-SEC-071). Same withhold bar as AdRoll / Microsoft / Zoho.
 * Mirrors JiraOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedJiraOAuth2Credentials {
  readonly cloudId: string;
  readonly accessToken: string;
}

function materialiseJiraApiToken(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): ResolvedJiraApiTokenCredentials {
  // domain (type=text) and email (type=text) land on instance.metadata (non-secret).
  // apiToken (type=password) lives in Vault. Merge defensively; Vault wins on
  // any collision so a regression that double-stores the token can't leak the
  // metadata copy.
  const schema = deps.connectorRegistry.tryGetSchema('jira');
  if (!schema) {
    throw new BadRequestException('No credential schema registered for vendor "jira"');
  }
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
  const require = (key: string) => requireFieldFromMerged(connectorInstanceId, schema, merged, key);
  return {
    domain: require('domain'),
    email: require('email'),
    apiToken: require('apiToken'),
  };
}

/** The ids come from the sign-in and are not secret, so they are in the metadata. svc renews the token, see refreshedAccessToken. */
async function materialiseJiraOAuth2(ctx: RenewingMaterialiseContext): Promise<ResolvedJiraOAuth2Credentials> {
  const cloudId = readMetadataString(ctx.instance.metadata, 'cloudId');
  if (!cloudId) {
    throw new BadRequestException(`Jira OAuth2 ConnectorInstance ${ctx.connectorInstanceId} is missing cloudId on metadata`);
  }
  return { cloudId, accessToken: await refreshedAccessToken('jira', ctx) };
}

export const jiraEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.JIRA_API_TOKEN,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.JIRA_API_TOKEN, creds: materialiseJiraApiToken(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
  {
    authType: ConnectorAuthTypeENUM.JIRA_OAUTH2,
    renewsStoredToken: true,
    // https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/
    refreshTokenDays: 90,
    hasApp: hasAppOf('jira'),
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.JIRA_OAUTH2, creds: await materialiseJiraOAuth2(ctx) }),
  },
];
