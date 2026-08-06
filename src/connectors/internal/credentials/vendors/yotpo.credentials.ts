import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';
import { throwClassifiedMintError } from '../helpers.js';

/**
 * Yotpo API Key auth (App Key + Secret Key), JIT-minted client_credentials bearer.
 * Two-field runner-facing envelope (P3 — secret-distribution hygiene, connector
 * depth campaign):
 *   - appKey      — non-secret → instance.metadata
 *   - accessToken — minted JIT during resolution — NOT persisted
 * `secretKey` (type=password → Vault (SecretRef)) is read HERE to perform the
 * mint but never crosses the svc→runner boundary — matching cvent/domo/
 * zoominfo exactly.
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
 * ── History (P1 → P2 → P3) ────────────────────────────────────────────────
 * P1 (0980061c/8149a52b) added the JIT-minted `accessToken` to the envelope
 * but kept forwarding `secretKey` UNCHANGED alongside it (LEGACY-COMPAT):
 * Yotpo's three typed runner components minted their OWN bearer client-side
 * from `secretKey` on first authenticated call, so dropping it then would
 * have broken every deployed instance.
 *
 * P2 (runner `5c990664`, secret-distribution hygiene) migrated all three
 * typed components (yotpo-list-reviews, yotpo-get-product-reviews,
 * yotpo-create-review) plus `runner/src/connectors/yotpo/_shared.ts`'s
 * `makeYotpoClient` onto the pre-minted `accessToken` — the client-side mint
 * is deleted from the runner entirely.
 *
 * P3 (this arm, ships in the SAME svc push as the runner-pin bump to
 * `5c990664` — see package.json — so the new envelope shape only ever
 * reaches a runner that already reads `accessToken`) drops `secretKey` from
 * the envelope. This arm now matches cvent/domo/zoominfo exactly; the
 * LEGACY-COMPAT carve-out is retired.
 */
export interface ResolvedYotpoApiKeyCredentials {
  readonly appKey: string;
  readonly accessToken: string;
}

/**
 * Yotpo API_KEY materialiser.
 *
 * appKey is non-secret → instance.metadata. secretKey is type=password →
 * Vault payload (parsed), read here ONLY to perform the mint — it never
 * appears in the returned envelope (P3). accessToken is minted JIT — never
 * persisted in Vault — via a client_credentials exchange against Yotpo's
 * fixed token endpoint. Mirrors the mint/error-handling shape of the
 * cvent/domo/zoominfo materialisers exactly.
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

  // secretKey stops HERE — P3 (see file-header doc). It is never forwarded to
  // the runner, matching cvent/domo/zoominfo.
  return {
    appKey: merged.appKey,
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
