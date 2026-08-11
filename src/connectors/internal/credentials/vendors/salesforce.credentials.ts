import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';

/**
 * Credential shape for a Salesforce ConnectorInstance
 * (authType=SALESFORCE_CLIENT_CREDENTIALS). myDomainUrl + consumerKey are
 * non-sensitive (stitched in from metadata); consumerSecret comes from Vault.
 *
 * ── PHASE 1 of the class-1 async-mint migration (connector depth campaign,
 * `meta/todo_and_plans/2026-08-02-connector-depth-execution-plan.md` §ADDENDUM)
 * ─────────────────────────────────────────────────────────────────────────────
 * `accessToken` + `instanceUrl` are ADDITIVE: svc now performs the
 * client_credentials exchange at resolve time so a raw-REST passthrough can
 * authenticate WITHOUT the runner ever minting from `consumerSecret`.
 *
 * `consumerSecret` is deliberately still forwarded. It is the one documented
 * exception in `oauthEnvelopeShape.spec.ts` because the five typed
 * `salesforce-*` components go through jsforce, whose `OAuth2` client mints
 * its own session in-runner (`makeSalesforceClient`,
 * runner/src/connectors/salesforce/_shared.ts). Dropping it here today breaks
 * every one of them. Migrating those components onto the pre-minted
 * `accessToken`/`instanceUrl` (jsforce accepts `new Connection({ accessToken,
 * instanceUrl })` with no OAuth handshake) is PHASE 2, and dropping
 * `consumerSecret` from this envelope is PHASE 3 — the same P1→P2→P3 sequence
 * yotpo already completed (see yotpo.credentials.ts's header).
 *
 * MINT FAILURE DEGRADES, IT DOES NOT THROW. Every field in the pre-Phase-1
 * envelope is still produced when the mint fails, so a Salesforce outage (or a
 * connected app without the Client Credentials flow enabled) leaves the five
 * typed components working exactly as they did before this arm existed. Only
 * the passthrough — the sole consumer of the new fields — degrades, and it
 * fails with a clean `CONNECTOR_AUTH_FAILED` naming the missing token rather
 * than sending `Bearer undefined`. A hard throw here would convert an additive
 * change into a fleet-wide regression on the vendor's worst day.
 */
export interface ResolvedSalesforceCredentials {
  readonly myDomainUrl: string;
  readonly consumerKey: string;
  readonly consumerSecret: string;
  /** JIT-minted at resolve time — absent when the mint failed (see header). */
  readonly accessToken?: string;
  /** Per-tenant REST base from the token response — absent when the mint failed. */
  readonly instanceUrl?: string;
}

async function materialiseSalesforce(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): Promise<ResolvedSalesforceCredentials> {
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

  const base = { myDomainUrl: meta.myDomainUrl, consumerKey: meta.consumerKey, consumerSecret };

  // Additive JIT mint. Failures degrade to the pre-Phase-1 envelope rather than
  // failing resolution — see the interface header for why.
  try {
    const { accessToken, instanceUrl } = await deps.salesforceToken.mintToken(meta.myDomainUrl, meta.consumerKey, consumerSecret);
    return { ...base, accessToken, instanceUrl };
  } catch (err) {
    // Message only — never the error object, whose cause chain can carry the
    // request body (and so consumerSecret). The message is ALSO scrubbed:
    // `SalesforceTokenService` never interpolates the secret, but this log line
    // is the one place an upstream/library message would reach a log sink, and
    // the logger's redaction is key-based (it cannot see inside a string).
    // split/join, not replace — replace only hits the first occurrence.
    const raw = err instanceof Error ? err.message : String(err);
    const safe = raw.split(consumerSecret).join('[REDACTED]');
    deps.logger.warn(`Salesforce JIT token mint failed for ConnectorInstance ${connectorInstanceId}; resolving without accessToken/instanceUrl (typed components unaffected): ${safe}`);
    return base;
  }
}

export const salesforceEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.SALESFORCE_CLIENT_CREDENTIALS,
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.SALESFORCE_CLIENT_CREDENTIALS, creds: await materialiseSalesforce(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
];
