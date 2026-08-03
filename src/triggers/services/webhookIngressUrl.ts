import { getPublicBaseUrl } from '../../oauth/oauth.config.js';

/**
 * SEC-MONDAY-AUD — the publicly-reachable ingress URL of ONE webhook trigger.
 *
 * This is the value a vendor that binds a bearer token to an endpoint puts in
 * the token's `aud` claim (today: monday, which echoes back the webhook URL it
 * was registered with). `WebhookIngressService` passes it as
 * `VerifyArgs.expectedAudience`, which makes `MondayJwtStrategy`'s audience
 * check mandatory — closing HIGH-2's "a token minted for any other endpoint of
 * the same monday app verifies here".
 *
 * WHY IT IS DERIVED, NOT PERSISTED
 * --------------------------------
 * The obvious alternative — a `WebhookTriggerConfig.expectedAudience` column
 * written at Trigger-row creation — is worse on every axis:
 *
 *  - **It cannot drift.** A persisted copy is a snapshot of `PUBLIC_BASE_URL`
 *    at provisioning time. Move a domain, promote a flow between environments,
 *    or fix a base-URL typo, and every monday trigger silently 401s with a
 *    stored value that no longer matches the URL the request actually arrived
 *    on — the exact class of drift MED-4 exists to fix. Derived from the
 *    request's own route parameters, the audience is *by construction* the
 *    endpoint being called.
 *  - **The triggerId does not exist yet.** `buildConnectorWebhookExtraConfig`
 *    runs in `TriggerSyncService` BEFORE `em.save` generates the row's id, so
 *    persisting would require a second post-insert UPDATE.
 *  - **No backfill.** Every already-provisioned monday trigger is covered the
 *    moment this deploys; a persisted field would need a data migration.
 *  - **No cross-repo change.** No shared-dto field, no DTO, no migration slot.
 *
 * Nothing is given up: monday's `aud` IS the registered URL, so there is no
 * per-trigger value to override. Precedent: `canonicalServerUrl()` in
 * `oauth.config.ts` derives the MCP OAuth audience exactly this way.
 *
 * MUST STAY IN LOCKSTEP with `WebhooksController` — `@Controller('webhooks')` +
 * `@Post(':flowId/:triggerId')`. Pinned by a unit test that reads the route
 * metadata off the controller rather than restating the path.
 *
 * The base URL comes from `getPublicBaseUrl()`, which REFUSES TO BOOT in
 * production/staging when `PUBLIC_BASE_URL` is unset, so a deployed instance
 * can never compute a placeholder audience. In local dev it falls back to
 * `http://localhost:3000`: an operator tunnelling monday deliveries must set
 * `PUBLIC_BASE_URL` to the tunnel URL they registered — the same requirement
 * OAuth and MCP already impose.
 */
export function webhookIngressUrl(flowId: string, triggerId: string): string {
  const base = getPublicBaseUrl().replace(/\/+$/, '');
  return `${base}/webhooks/${flowId}/${triggerId}`;
}
