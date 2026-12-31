import { Injectable } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { constantTimeStringEqual } from '@kineticflux/shared-dto/crypto';
import { posIntEnv } from '../../shared/config/posIntEnv.js';
import { MAX_TOLERANCE_SECONDS } from './tsV1Hmac.strategy.js';
import { SignatureStrategy, VerifyArgs, VerifyResult, hasNoUsableSecret } from './signatureStrategy.js';

/**
 * The HTTP method HubSpot signs.
 *
 * Constant rather than plumbed, because the ingress route it protects is
 * `@Post(':flowId/:triggerId')` on `WebhooksController` — there is exactly one
 * method a delivery can arrive with, and `webhookIngressUrl.spec.ts` already
 * pins that route's shape by reading the controller's metadata. Plumbing a
 * caller-supplied method would make the signed string depend on attacker input
 * for no gain.
 */
const SIGNED_METHOD = 'POST';

/** HubSpot documents 5 minutes; used when the trigger row carries no usable window. */
const DEFAULT_TOLERANCE_SECONDS = 300;

/** Deployment-wide override, for remediating clock skew without editing trigger rows. */
const TOLERANCE_ENV_VAR = 'KF_HUBSPOT_WEBHOOK_TOLERANCE_SECONDS';

/**
 * HubSpot `X-HubSpot-Signature-v3` verification.
 *
 * Scheme (developers.hubspot.com "Validating requests", verified 2026-08-10):
 *
 *   X-HubSpot-Request-Timestamp: 1754827200000        // unix MILLISECONDS
 *   X-HubSpot-Signature-v3:      <base64 HMAC-SHA256>
 *
 *   message  = requestMethod + requestUri + requestBody + timestamp
 *   expected = base64 HMAC-SHA256(message, appClientSecret)
 *
 * and "reject the request if the timestamp is older than 5 minutes".
 *
 * ── WHAT MAKES THIS SCHEME DIFFERENT ────────────────────────────────────────
 * Every other body-HMAC strategy here signs only bytes the request carries.
 * HubSpot also signs the **request URI**, which binds a signature to ONE
 * endpoint: a delivery captured from another trigger of the same app cannot be
 * replayed here, because the URI inside the HMAC would not match. That is a
 * strictly stronger property, and it is only real if the URI we verify against
 * is the one the request actually arrived on.
 *
 * The URI comes from `args.expectedAudience`, which `WebhookIngressService`
 * derives per-request as `webhookIngressUrl(flowId, triggerId)` —
 * `${PUBLIC_BASE_URL}/webhooks/${flowId}/${triggerId}`. That is the same
 * derived-not-persisted value `MondayJwtStrategy` uses for its `aud` check, and
 * for the same reasons (see `webhookIngressUrl.ts`): it cannot drift from the
 * route being called, needs no backfill, and refuses to boot with an unset
 * `PUBLIC_BASE_URL` in a deployed environment.
 *
 * FAIL-CLOSED: with no `expectedAudience` there is nothing honest to verify
 * against, so verification is REFUSED rather than falling back to signing the
 * body alone. A fallback would silently discard the endpoint binding — exactly
 * the "control that quietly does nothing" class this workstream's review
 * flagged.
 *
 * OPERATOR NOTE: HubSpot signs the URI it POSTs to, byte for byte. The target
 * URL registered on the HubSpot app must therefore equal `PUBLIC_BASE_URL` +
 * the ingress path EXACTLY — a trailing slash, a different host spelling, or an
 * appended query string all produce a valid-but-non-matching signature, which
 * surfaces as a uniform 401 with `SIGNATURE_INVALID` in the delivery log. The
 * trigger's read-only "Endpoint" field is the copyable source of truth.
 */
@Injectable()
export class HubSpotV3SignatureStrategy implements SignatureStrategy {
  readonly id = SignatureStrategyENUM.HUBSPOT_V3;

  verify(args: VerifyArgs): VerifyResult {
    // INFO-1: an empty/whitespace-only secret is a misconfiguration, never a
    // credential — reject structurally before any compare. See
    // `hasNoUsableSecret`.
    if (hasNoUsableSecret(args)) return { ok: false, reason: 'SIGNATURE_INVALID' };

    const now = args.now ?? Date.now;

    const presented = args.headers[args.signatureHeader.toLowerCase()];
    if (!presented) return { ok: false, reason: 'SIGNATURE_INVALID' };

    // The endpoint binding is the point of this scheme — no URI, no verification.
    const requestUri = typeof args.expectedAudience === 'string' ? args.expectedAudience.trim() : '';
    if (requestUri.length === 0) return { ok: false, reason: 'SIGNATURE_INVALID' };

    // The timestamp is part of the signed message, so it must be present and
    // well-formed before anything else is worth doing.
    if (!args.timestampHeader) return { ok: false, reason: 'SIGNATURE_INVALID' };
    const tsRaw = args.headers[args.timestampHeader.toLowerCase()];
    if (!tsRaw) return { ok: false, reason: 'SIGNATURE_INVALID' };

    // HubSpot sends unix MILLISECONDS in this header (13 digits) — NOT the
    // seconds Stripe/Zoom use. `parseWebhookTimestamp` is deliberately not used:
    // it also accepts ISO-8601, and a non-numeric value cannot be a real HubSpot
    // header, so accepting one would widen the parse surface for no benefit.
    //
    // Normalise ONCE and sign the SAME string that was validated (INFO-2): a
    // check on the trimmed value paired with an HMAC over the untrimmed one is
    // the shape that becomes a bypass the moment either side is loosened.
    const ts = tsRaw.trim();
    if (!/^\d{12,14}$/.test(ts)) return { ok: false, reason: 'SIGNATURE_INVALID' };
    const tsMs = Number(ts);

    // Replay window before the HMAC: cheaper, and it does not leak whether the
    // signature would have verified. Math.abs also rejects future-dated headers.
    const driftSec = Math.abs((now() - tsMs) / 1000);
    if (driftSec > this.resolveToleranceSeconds(args)) {
      return { ok: false, reason: 'REPLAY_WINDOW_EXPIRED' };
    }

    // `method + uri + rawBody + ts` over BYTES. The body is concatenated as
    // received; stringifying it would reorder keys / drop whitespace and never
    // match what HubSpot signed.
    const message = Buffer.concat([Buffer.from(`${SIGNED_METHOD}${requestUri}`, 'utf8'), args.rawBody, Buffer.from(ts, 'utf8')]);
    const expected = createHmac('sha256', args.secret).update(message).digest('base64');

    return constantTimeStringEqual(expected, presented) ? { ok: true } : { ok: false, reason: 'SIGNATURE_INVALID' };
  }

  /** Same precedence as {@link TsV1HmacStrategy}: env → persisted config → vendor default. */
  private resolveToleranceSeconds(args: VerifyArgs): number {
    const raw = process.env[TOLERANCE_ENV_VAR];
    if (raw !== undefined && raw.trim() !== '') {
      return Math.min(posIntEnv(raw, DEFAULT_TOLERANCE_SECONDS, 1), MAX_TOLERANCE_SECONDS);
    }
    const configured = args.replayWindowSeconds;
    if (Number.isFinite(configured) && configured >= 1) {
      return Math.min(Math.floor(configured), MAX_TOLERANCE_SECONDS);
    }
    return DEFAULT_TOLERANCE_SECONDS;
  }
}
