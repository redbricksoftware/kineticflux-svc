import { createHmac } from 'node:crypto';
import { parseWebhookTimestamp } from '@kineticflux/shared-dto/network';
import { constantTimeStringEqual } from '@kineticflux/shared-dto/crypto';
import { type VerifyArgs, type VerifyResult, hasNoUsableSecret } from './signatureStrategy.js';

export interface StandardHmacOptions {
  /** HMAC digest algorithm. Caller must pass this statically — never from user config. */
  algorithm: 'sha1' | 'sha256';
  /** Output encoding of the computed digest. */
  encoding: 'hex' | 'base64';
  /** Prefix prepended to the encoded digest before comparison (e.g. `'sha256='`, `'sha1='`, `'hmac-sha256='`, `''`). */
  prefix: string;
  /** When true, base64-decode `args.secret` to raw key bytes (e.g. Airtable's `macSecretBase64`). */
  decodeBase64Secret?: boolean;
  /** When false, skip `args.timestampHeader` replay checking even if present on `args`. */
  checkTimestampHeader?: boolean;
}

/**
 * Shared timing-safe HMAC webhook signature verifier used by the individual
 * `@Injectable()` strategy classes (`HmacSha256Strategy`, `HmacSha256Base64Strategy`,
 * `HmacSha256HexStrategy`, `HmacSha1Strategy`, `AirtableHmacSha256Strategy`).
 *
 * Security invariants preserved verbatim:
 *  - Rejects empty/whitespace-only secrets before any comparison.
 *  - Fails fast when the signature header is missing.
 *  - Validates timestamp replay window BEFORE computing the HMAC.
 *  - Compares digests via `constantTimeStringEqual` (hash-then-`timingSafeEqual`).
 */
export function verifyStandardHmacWebhook(args: VerifyArgs, opts: StandardHmacOptions): VerifyResult {
  if (hasNoUsableSecret(args)) return { ok: false, reason: 'SIGNATURE_INVALID' };

  const sig = args.headers[args.signatureHeader.toLowerCase()];
  if (!sig) return { ok: false, reason: 'SIGNATURE_INVALID' };

  let signedPayload = args.rawBody;
  if (opts.checkTimestampHeader !== false && args.timestampHeader) {
    const tsRaw = args.headers[args.timestampHeader.toLowerCase()];
    if (!tsRaw) return { ok: false, reason: 'SIGNATURE_INVALID' };

    const tsMs = parseWebhookTimestamp(tsRaw);
    if (tsMs === null) return { ok: false, reason: 'SIGNATURE_INVALID' };

    const now = args.now ?? Date.now;
    const driftSec = Math.abs((now() - tsMs) / 1000);
    if (driftSec > args.replayWindowSeconds) {
      return { ok: false, reason: 'REPLAY_WINDOW_EXPIRED' };
    }
    signedPayload = Buffer.concat([Buffer.from(`${tsRaw}.`, 'utf8'), args.rawBody]);
  }

  const key = opts.decodeBase64Secret ? Buffer.from(args.secret, 'base64') : args.secret;
  const mac = createHmac(opts.algorithm, key).update(signedPayload).digest(opts.encoding);
  const expected = `${opts.prefix}${mac}`;
  return constantTimeStringEqual(expected, sig) ? { ok: true } : { ok: false, reason: 'SIGNATURE_INVALID' };
}
