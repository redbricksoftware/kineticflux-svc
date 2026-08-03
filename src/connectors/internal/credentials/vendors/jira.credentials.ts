import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';
import { requireFieldFromMerged } from '../helpers.js';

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

/**
 * Jira OAuth2 (JIRA_OAUTH2) materialiser.
 *
 * Refreshes the access token svc-side using the deployment-wide Jira OAuth
 * client credentials (env: JIRA_OAUTH_CLIENT_ID / JIRA_OAUTH_CLIENT_SECRET).
 * Atlassian rotates the refresh token on each refresh — the new refreshToken
 * is written back to Vault so the rolling chain is never broken.
 *
 * Best-effort Vault write: a write failure is logged as WARN but does NOT fail
 * the run — the in-memory token is valid and the next resolve simply refreshes
 * again. Concurrency: two simultaneous runs may both refresh and write
 * (last-write-wins). Atlassian's reuse grace window keeps the losing run's
 * refresh token valid for a short period.
 *
 * Falls back to the stored token without refreshing when the deployment does
 * not have JIRA_OAUTH_CLIENT_ID/JIRA_OAUTH_CLIENT_SECRET configured — this
 * preserves backward compatibility for self-hosted deployments using a
 * different OAuth app model.
 */
async function materialiseJiraOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, secretRef: SecretRef, deps: MaterialiserDeps): Promise<ResolvedJiraOAuth2Credentials> {
  // cloudId is non-secret → lives on instance.metadata (written by the OAuth callback
  // after fetching accessible-resources). accessToken and refreshToken (type=password)
  // live in Vault. Merge defensively; Vault wins on any collision.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
  if (typeof merged.cloudId !== 'string' || !merged.cloudId) {
    throw new BadRequestException(`Jira OAuth2 ConnectorInstance ${connectorInstanceId} is missing cloudId on metadata`);
  }
  if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
    throw new BadRequestException(`Jira OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
  }
  // Validate the refresh token is present (confirms a complete OAuth handshake was
  // persisted, and it is the input to the refresh below) but do NOT forward it to
  // the runner — see the withhold note on ResolvedJiraOAuth2Credentials.
  if (typeof merged.refreshToken !== 'string' || !merged.refreshToken) {
    throw new BadRequestException(`Jira OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
  }

  const clientId = process.env['JIRA_OAUTH_CLIENT_ID'];
  const clientSecret = process.env['JIRA_OAUTH_CLIENT_SECRET'];

  if (!clientId || !clientSecret) {
    // Deployment is not configured for server-side Jira OAuth refresh — return
    // the stored tokens as-is (backward-compatible for deployments that use a
    // different OAuth app model or have not yet set the env vars).
    deps.logger.warn(`Jira token refresh skipped for ConnectorInstance ${connectorInstanceId}: JIRA_OAUTH_CLIENT_ID/JIRA_OAUTH_CLIENT_SECRET not configured — serving stored token (may be stale)`);
    return { cloudId: merged.cloudId, accessToken: merged.accessToken };
  }

  const refreshed = await deps.jiraToken.refresh({ clientId, clientSecret, refreshToken: merged.refreshToken });
  const accessTokenExpiresAt = Date.now() + refreshed.expiresInSec * 1000;

  // Persist the new accessToken and (possibly rotated) refreshToken back to
  // Vault so the rolling chain is never broken. Best-effort — a write failure
  // must NOT fail the run; the in-memory token is valid.
  const updatedSecret: Record<string, unknown> = {
    ...parsed,
    accessToken: refreshed.accessToken,
    refreshToken: refreshed.refreshToken,
    accessTokenExpiresAt,
  };
  try {
    // Phase-aware write-back: routes through SecretRefService.update() so a
    // Phase-2 org re-encrypts under the DEK+KEK chain instead of writing
    // plaintext (W0.12 — write-side mirror of XC-secrets-F1).
    await deps.secretRefService.update(instance.organizationId, secretRef.secretRefId, { value: JSON.stringify(updatedSecret) }, 'system-oauth-refresh');
  } catch (err) {
    deps.logger.warn(`Jira token refresh persisted-write failed for ConnectorInstance ${connectorInstanceId} (continuing with in-memory token): ${(err as Error).message}`);
  }

  // The rotated refreshToken is persisted to Vault above; only the short-lived
  // accessToken crosses the runner boundary.
  return { cloudId: merged.cloudId, accessToken: refreshed.accessToken };
}

export const jiraEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.JIRA_API_TOKEN,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.JIRA_API_TOKEN, creds: materialiseJiraApiToken(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
  {
    authType: ConnectorAuthTypeENUM.JIRA_OAUTH2,
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.JIRA_OAUTH2, creds: await materialiseJiraOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.secretRef, ctx.deps) }),
  },
];
