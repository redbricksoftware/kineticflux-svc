import { createHmac } from 'node:crypto';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { constantTimeStringEqual } from '@kineticflux/shared-dto/crypto';
import { posIntEnv } from '../../shared/config/posIntEnv.js';
import { SignatureStrategy, VerifyArgs, VerifyResult, hasNoUsableSecret } from './signatureStrategy.js';

/**
 * Shared implementation of the `t=<unix-seconds>,v1=<hex>` webhook signature
 * family.
 *
 * WHY ONE CLASS FOR TWO VENDORS
 * -----------------------------
 * Stripe and Calendly document byte-identical schemes: same header grammar
 * (comma-separated `key=value` pairs), same signed payload
 * (`${timestamp}.${rawBody}`), same algorithm (HMAC-SHA256), same encoding
 * (lowercase hex), same replay-window intent. Only the header NAME and the
 * documented tolerance differ, and both of those are already per-instance
 * configuration. Duplicating ~90 lines of parsing and constant-time compare
 * per vendor would mean two places to get a security primitive wrong.
 *
 * They keep DISTINCT `SignatureStrategyENUM` members even so — the enum value
 * persists in `Trigger.config` and is operator-facing, so it stays
 * vendor-truthful. This class is the implementation, not the vocabulary.
 *
 * WHAT IS DELIBERATELY STRICT
 * ---------------------------
 * - The timestamp comes from INSIDE the signature header (`t=`), not from a
 *   separate `timestampHeader`. Both vendors sign the timestamp, so a
 *   separate header would be unauthenticated input. `timestampHeader` is
 *   therefore `null` in these vendors' override entries and is ignored here.
 * - The replay window is checked BEFORE the HMAC is computed: cheaper, and it
 *   does not leak whether the signature would otherwise have verified.
 * - The compare is `constantTimeStringEqual` (hash-then-`timingSafeEqual`),
 *   which is length-independent and never throws on a malformed candidate.
 * - Every candidate signature is compared; the loop does not short-circuit on
 *   the first match.
 */

/**
 * Upper bound on any tolerance, whatever the source. A window measured in
 * hours is indistinguishable from no replay protection at all, so an operator
 * typo in the env knob cannot silently disable the check.
 */
export const MAX_TOLERANCE_SECONDS = 3600;

/**
 * Cap on how many `v1=` candidates are evaluated per request.
 *
 * Stripe emits at most two (during the 24h secret-rotation overlap); Calendly
 * emits one. Each candidate costs two SHA-256 passes, so an unbounded list is
 * a small CPU-amplification lever for an unauthenticated caller. Extra
 * candidates beyond the cap are ignored rather than rejected — a legitimate
 * sender never reaches it, and rejecting outright would turn a vendor adding a
 * third rotation slot into a hard outage.
 */
const MAX_SIGNATURE_CANDIDATES = 8;

/** Parsed form of a `t=…,v1=…[,v1=…]` header. */
export interface TsV1Header {
  /** Raw `t` value, verbatim — it is part of the signed payload, so it must not be reformatted. */
  timestamp: string | null;
  /** Every `v1` value, in header order, capped at {@link MAX_SIGNATURE_CANDIDATES}. */
  signatures: string[];
}

/**
 * Parse a `t=…,v1=…` signature header.
 *
 * Split on the FIRST `=` only: hex signatures never contain `=`, but parsing
 * with a naive `split('=')` would silently truncate any future base64 scheme,
 * and a truncated signature that happens to compare equal is the kind of bug
 * this whole file exists to avoid. Unknown schemes (Stripe's legacy `v0=`) are
 * ignored, not treated as errors.
 */
export function parseTsV1Header(raw: string | undefined | null): TsV1Header {
  const out: TsV1Header = { timestamp: null, signatures: [] };
  if (typeof raw !== 'string' || raw.length === 0) return out;

  for (const part of raw.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (value.length === 0) continue;
    // First `t` wins: a duplicated `t` is malformed input, and taking the last
    // would let an attacker append a fresh timestamp to a captured header.
    if (key === 't' && out.timestamp === null) out.timestamp = value;
    else if (key === 'v1' && out.signatures.length < MAX_SIGNATURE_CANDIDATES) out.signatures.push(value);
  }
  return out;
}

/** Concrete subclasses supply only these three values. */
export abstract class TsV1HmacStrategy implements SignatureStrategy {
  abstract readonly id: SignatureStrategyENUM;

  /**
   * Vendor's documented tolerance, used only when the trigger's persisted
   * `replayWindowSeconds` is missing or nonsensical. Not the primary source —
   * see {@link resolveToleranceSeconds}.
   */
  protected abstract readonly defaultToleranceSeconds: number;

  /**
   * Deployment-wide override, for remediating clock skew without editing every
   * trigger row. Validated through `posIntEnv` and clamped to
   * {@link MAX_TOLERANCE_SECONDS}; a missing / non-numeric / zero / negative
   * value falls through to the persisted config rather than disabling the check.
   */
  protected abstract readonly toleranceEnvVar: string;

  verify(args: VerifyArgs): VerifyResult {
    // INFO-1: an empty/whitespace-only secret is a misconfiguration, never a
    // credential — reject structurally before any compare. See
    // `hasNoUsableSecret`.
    if (hasNoUsableSecret(args)) return { ok: false, reason: 'SIGNATURE_INVALID' };

    const now = args.now ?? Date.now;
    const parsed = parseTsV1Header(args.headers[args.signatureHeader.toLowerCase()]);

    // Missing header, or a header carrying no usable `t`/`v1` pair.
    if (parsed.timestamp === null || parsed.signatures.length === 0) {
      return { ok: false, reason: 'SIGNATURE_INVALID' };
    }

    // Both vendors send unix-epoch SECONDS. `parseWebhookTimestamp` is not used
    // here on purpose: it also accepts ISO-8601, and a non-numeric `t` cannot be
    // a legitimate Stripe/Calendly header — accepting one would widen the parse
    // surface for no vendor benefit.
    if (!/^\d{9,11}$/.test(parsed.timestamp)) {
      return { ok: false, reason: 'SIGNATURE_INVALID' };
    }
    const tsMs = Number(parsed.timestamp) * 1000;

    // Replay window first — before any HMAC work. Math.abs also rejects
    // future-dated headers (clock-skew abuse), matching the other strategies.
    const driftSec = Math.abs((now() - tsMs) / 1000);
    if (driftSec > this.resolveToleranceSeconds(args)) {
      return { ok: false, reason: 'REPLAY_WINDOW_EXPIRED' };
    }

    // signed_payload = `${t}.${rawBody}`, built over BYTES. Stringifying the
    // body would reorder keys / drop whitespace and never match.
    const signedPayload = Buffer.concat([Buffer.from(`${parsed.timestamp}.`, 'utf8'), args.rawBody]);
    const expected = createHmac('sha256', args.secret).update(signedPayload).digest('hex');

    // No short-circuit: every candidate is compared so the loop's duration does
    // not depend on which one matched.
    let matched = false;
    for (const candidate of parsed.signatures) {
      if (constantTimeStringEqual(expected, candidate)) matched = true;
    }
    return matched ? { ok: true } : { ok: false, reason: 'SIGNATURE_INVALID' };
  }

  /**
   * Tolerance precedence: env override → persisted per-trigger
   * `replayWindowSeconds` → vendor default. The env knob wins outright because
   * its whole purpose is remediating a clock problem that a per-trigger DB edit
   * cannot fix quickly.
   */
  protected resolveToleranceSeconds(args: VerifyArgs): number {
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
