import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * GitHub PAT credentials (authType=GITHUB_PAT). Single field: the personal
 * access token (classic ghp_* or fine-grained github_pat_*). Stored entirely
 * in Vault — no metadata split needed.
 */
export interface ResolvedGitHubPatCredentials {
  readonly token: string;
}

/**
 * GitHub App credentials (authType=GITHUB_APP). Three-field envelope: appId,
 * privateKey, installationId. All three are sensitive — the privateKey signs
 * JWTs, the appId and installationId together identify the installation.
 * All three live in Vault; no metadata split.
 */
export interface ResolvedGitHubAppCredentials {
  readonly appId: string;
  readonly privateKey: string;
  readonly installationId: string;
}

function materialiseGitHubPat(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedGitHubPatCredentials {
  // token is type='password' — lives entirely in Vault.
  const token = parsed.token;
  if (typeof token !== 'string' || !token) {
    throw new BadRequestException(`GitHub PAT vault secret for ConnectorInstance ${connectorInstanceId} is missing token`);
  }
  return { token };
}

function materialiseGitHubApp(connectorInstanceId: string, parsed: Record<string, unknown>, instance?: { metadata?: Record<string, unknown> | null }): ResolvedGitHubAppCredentials {
  // privateKey is type='pem' → Vault payload (parsed).
  // appId and installationId are type='text' → instance.metadata (non-sensitive).
  // Merge defensively; Vault wins on any overlap so a regression that
  // double-stores text fields can't leak the metadata copy.
  const merged: Record<string, unknown> = { ...(instance?.metadata ?? {}), ...parsed };

  const appId = merged.appId;
  if (typeof appId !== 'string' || !appId) {
    throw new BadRequestException(`GitHub App vault secret for ConnectorInstance ${connectorInstanceId} is missing appId`);
  }
  const privateKey = merged.privateKey;
  if (typeof privateKey !== 'string' || !privateKey) {
    throw new BadRequestException(`GitHub App vault secret for ConnectorInstance ${connectorInstanceId} is missing privateKey`);
  }
  const installationId = merged.installationId;
  if (typeof installationId !== 'string' || !installationId) {
    throw new BadRequestException(`GitHub App vault secret for ConnectorInstance ${connectorInstanceId} is missing installationId`);
  }
  return { appId, privateKey, installationId };
}

export const githubEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.GITHUB_PAT,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.GITHUB_PAT, creds: materialiseGitHubPat(ctx.connectorInstanceId, ctx.parsed) }),
  },
  {
    authType: ConnectorAuthTypeENUM.GITHUB_APP,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.GITHUB_APP, creds: materialiseGitHubApp(ctx.connectorInstanceId, ctx.parsed, ctx.instance) }),
  },
];
