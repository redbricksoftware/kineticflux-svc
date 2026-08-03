import { createHmac } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { constantTimeStringEqual } from '@kineticflux/runner/crypto';
import { posIntEnv } from '../../shared/config/posIntEnv.js';
import { MAX_TOLERANCE_SECONDS } from './tsV1Hmac.strategy.js';
import { SignatureStrategy, VerifyArgs, VerifyResult, hasNoUsableSecret } from './signatureStrategy.js';

/**
 * Zoom webhook signature verification.
 *
 * Scheme (developers.zoom.us "Webhooks / Verify with your webhook secret token"):
 *
 *   x-zm-request-timestamp: 1658940994          // unix SECONDS
 *   x-zm-signature:         v0=<hex HMAC-SHA256>
 *
 *   message  = `v0:${x-zm-request-timestamp}:${rawBody}`
 *   expected = `v0=` + hex HMAC-SHA256(message, secretToken)
 *
 * Byte-identical in construction to Slack's v0 scheme. Note Zoom's own sample
 * builds the message with `JSON.stringify(request.body)`; that only works
 * because Zoom happens to send compact JSON. We sign the RAW BYTES, which is
 * correct for any formatting the vendor might send.
 *
 * Unlike Stripe/Calendly, the timestamp arrives in a SEPARATE header — but it
 * is inside the signed message, so it is authenticated and safe to gate on.
 * `timestampHeader` is therefore set in Zoom's override entry (rather than
 * null) and honoured here.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * KNOWN LIMITATION — the `endpoint.url_validation` challenge is NOT answered.
 * ─────────────────────────────────────────────────────────────────────────────
 * Zoom proves endpoint ownership by POSTing
 *   {"event":"endpoint.url_validation","payload":{"plainToken":"…"}}
 * and requiring a 200/204 within 3 seconds carrying
 *   {"plainToken":"…","encryptedToken":"<hex HMAC-SHA256(plainToken, secretToken)>"}
 *
 * That request IS signed like any other, so this strategy verifies it
 * correctly — but the generic ingress route
 * (`src/triggers/controllers/webhooks.controller.ts`) is fixed at
 * `@HttpCode(HttpStatus.ACCEPTED)` with a fixed `{flowRunId, …}` response body
 * and offers no seam to shape a per-vendor response. So the challenge verifies
 * and then gets answered 202 with the wrong body, and Zoom's "Validate" button
 * fails.
 *
 * Two ways to close it, both architecture decisions rather than connector work:
 *   (a) a response-shaping hook on the generic ingress (a strategy-adjacent
 *       `challengeResponse(args)` returning `{status, body} | null`, consulted
 *       after verification succeeds) — keeps Archetype A for every vendor;
 *   (b) an Archetype-B controller for Zoom — ~550+ LOC and the thing the
 *       trigger workstream exists to avoid.
 * Option (a) also retires Slack's `url_verification` special case, so it is the
 * better buy. Flagged for `technical-architect`; deliberately not built here.
 */
@Injectable()
export class ZoomSignatureStrategy implements SignatureStrategy {
  readonly id = SignatureStrategyENUM.ZOOM_V0;

  /** Zoom publishes no tolerance of its own; 300s matches the platform default. */
  private readonly defaultToleranceSeconds = 300;
  private readonly toleranceEnvVar = 'KF_ZOOM_WEBHOOK_TOLERANCE_SECONDS';

  verify(args: VerifyArgs): VerifyResult {
    // INFO-1: an empty/whitespace-only secret is a misconfiguration, never a
    // credential — reject structurally before any compare. See
    // `hasNoUsableSecret`.
    if (hasNoUsableSecret(args)) return { ok: false, reason: 'SIGNATURE_INVALID' };

    const now = args.now ?? Date.now;

    const presented = args.headers[args.signatureHeader.toLowerCase()];
    if (!presented) return { ok: false, reason: 'SIGNATURE_INVALID' };

    // The timestamp is part of the signed message, so it must be present and
    // well-formed before anything else is worth doing.
    if (!args.timestampHeader) return { ok: false, reason: 'SIGNATURE_INVALID' };
    const tsRaw = args.headers[args.timestampHeader.toLowerCase()];
    if (!tsRaw) return { ok: false, reason: 'SIGNATURE_INVALID' };

    // Zoom sends unix SECONDS in this header (the millisecond value in the body
    // is `event_ts`, a different field). A non-numeric value cannot be a real
    // Zoom header, so the parse stays narrow rather than accepting ISO-8601.
    //
    // INFO-2 (2026-08-03 security review): normalise ONCE, then use `ts`
    // everywhere. The previous code validated `tsRaw.trim()` but signed the
    // untrimmed `tsRaw`, so the value that passed the check and the value whose
    // bytes went into the HMAC could differ. Harmless in practice (Node's HTTP
    // parser strips OWS, and the regex rejects any embedded non-digit) but
    // "validate one variable, use another" is exactly the shape that becomes a
    // bypass the moment either side is loosened. Trimmed is also the correct
    // choice on the merits: Zoom signs the digits it sent, never the padding a
    // proxy might add.
    const ts = tsRaw.trim();
    if (!/^\d{9,11}$/.test(ts)) return { ok: false, reason: 'SIGNATURE_INVALID' };
    const tsMs = Number(ts) * 1000;

    // Replay window before the HMAC: cheaper, and it does not leak whether the
    // signature would have verified. Math.abs also rejects future-dated headers.
    const driftSec = Math.abs((now() - tsMs) / 1000);
    if (driftSec > this.resolveToleranceSeconds(args)) {
      return { ok: false, reason: 'REPLAY_WINDOW_EXPIRED' };
    }

    // `v0:${ts}:${rawBody}` over BYTES — the SAME `ts` that was validated and
    // replay-gated above (INFO-2), which is what Zoom signed.
    const message = Buffer.concat([Buffer.from(`v0:${ts}:`, 'utf8'), args.rawBody]);
    const expected = `v0=${createHmac('sha256', args.secret).update(message).digest('hex')}`;

    return constantTimeStringEqual(expected, presented) ? { ok: true } : { ok: false, reason: 'SIGNATURE_INVALID' };
  }

  /** Same precedence as {@link TsV1HmacStrategy}: env → persisted config → default. */
  private resolveToleranceSeconds(args: VerifyArgs): number {
    const raw = process.env[this.toleranceEnvVar];
    if (raw !== undefined && raw.trim() !== '') {
      return Math.min(posIntEnv(raw, this.defaultToleranceSeconds, 1), MAX_TOLERANCE_SECONDS);
    }
    const configured = args.replayWindowSeconds;
    if (Number.isFinite(configured) && configured >= 1) {
      return Math.min(Math.floor(configured), MAX_TOLERANCE_SECONDS);
    }
    return this.defaultToleranceSeconds;
  }
}
