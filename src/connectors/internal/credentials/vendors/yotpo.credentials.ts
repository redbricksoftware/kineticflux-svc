import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';
import { throwClassifiedMintError } from '../helpers.js';

/**
 * Yotpo API Key auth (App Key + Secret Key), JIT-minted client_credentials bearer.
 * Three-field envelope:
 *   - appKey      — non-secret → instance.metadata
 *   - secretKey   — type=password → Vault (SecretRef) — LEGACY-COMPAT, see below
 *   - accessToken — minted JIT during resolution — NOT persisted
 *
 * Connector depth campaign — class-1 async-mint
 * (meta/todo_and_plans/2026-08-02-connector-depth-execution-plan.md, ADDENDUM
 * under §Batches). Yotpo previously resolved through the generic schema-driven
 * API_KEY arm (`api-key.credentials.ts`), which forwarded `{ appKey, secretKey }`
 * verbatim WITHOUT exchanging them — a passthrough component would have had to
 * forward secretKey into the runner to mint its own bearer, which is the
 * security regression this class of fix exists to avoid. This vendor-scoped
 * arm intercepts before the generic fallthrough (mirrors trello/connectwise/
 * sentry/splunk's `vendor: 'yotpo'` override) and performs the mint svc-side.
 *
 * Fixed token endpoint (same for all customers — NO per-tenant subdomain):
 *   POST https://api.yotpo.com/oauth/token
 *   Body (JSON): { client_id: appKey, client_secret: secretKey, grant_type: 'client_credentials' }
 *
 * LEGACY-COMPAT — deliberately DIFFERENT from cvent/domo/zoominfo: those three
 * materialisers drop the client secret from the envelope ("stays in svc,
 * never forwarded to the runner"). Yotpo's THREE existing typed runner
 * components (yotpo-list-reviews, yotpo-get-product-reviews,
 * yotpo-create-review; runner/src/connectors/yotpo/_shared.ts's
 * `makeYotpoClient`) mint their OWN bearer client-side from `secretKey` on
 * first authenticated call. Dropping secretKey from this envelope today would
 * break every deployed instance of those three components. So this arm
 * CONTINUES to forward `secretKey` UNCHANGED alongside the new `accessToken`.
 * `accessToken` exists solely for the future `yotpo-api-request` passthrough
 * component (not yet built), which will read `accessToken` and never touch
 * `secretKey`.
 *
 * RUNNER FOLLOW-UP (out of scope for this svc-only change, tracked in the
 * connector depth plan): once the three typed components migrate to consume
 * the pre-minted `accessToken` instead of minting client-side, drop
 * `secretKey` from this envelope and from `ResolvedYotpoCreds` in
 * `runner/src/connectors/yotpo/_shared.ts`.
 */
export interface ResolvedYotpoApiKeyCredentials {
  readonly appKey: string;
  readonly secretKey: string;
  readonly accessToken: string;
}

/**
 * Yotpo API_KEY materialiser.
 *
 * appKey is non-secret → instance.metadata. secretKey is type=password →
 * Vault payload (parsed). accessToken is minted JIT — never persisted in
 * Vault — via a client_credentials exchange against Yotpo's fixed token
 * endpoint. Mirrors the mint/error-handling shape of the cvent/domo/zoominfo
 * materialisers; the ONLY departure is that secretKey is also forwarded
 * (LEGACY-COMPAT, see file-header doc).
 */
async function materialiseYotpo(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): Promise<ResolvedYotpoApiKeyCredentials> {
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  if (typeof merged.appKey !== 'string' || !merged.appKey) {
    throw new BadRequestException(`Yotpo ConnectorInstance ${connectorInstanceId} is missing appKey on metadata`);
  }
  if (typeof merged.secretKey !== 'string' || !merged.secretKey) {
    throw new BadRequestException(`Yotpo vault secret for ConnectorInstance ${connectorInstanceId} is missing secretKey`);
  }

  // Mint a fresh access token JIT — tokens are short-lived.
  // Never persisted in Vault; generated on every resolve call (same policy as
  // cvent/domo/zoominfo — the runner's own 15-min resolved-envelope cache,
  // keyed `${connectorInstanceId}::${flowRunId}`, is the only caching layer;
  // no svc-side token cache exists here, matching every precedent
  // materialiser exactly).
  let accessToken: string;
  try {
    accessToken = await deps.yotpoToken.mintToken(merged.appKey, merged.secretKey);
  } catch (err) {
    throwClassifiedMintError('Yotpo', connectorInstanceId, err);
  }

  // secretKey is forwarded UNCHANGED — LEGACY-COMPAT, see file-header doc.
  return {
    appKey: merged.appKey,
    secretKey: merged.secretKey,
    accessToken,
  };
}

export const yotpoEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.API_KEY,
    vendor: 'yotpo',
    materialise: async (ctx) => ({ vendor: 'yotpo', authType: ConnectorAuthTypeENUM.API_KEY, creds: await materialiseYotpo(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
];
