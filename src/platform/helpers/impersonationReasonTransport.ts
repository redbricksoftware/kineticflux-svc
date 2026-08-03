/**
 * Mirror of web/src/auth/impersonation/reasonTransport.ts's
 * encodeImpersonationReason. The X-Impersonation-Reason header carries the
 * admin's elevation justification base64-encoded (UTF-8 bytes) so non-Latin1
 * characters (accents, CJK, emoji, …) survive the HTTP header ByteString
 * restriction (WEB-BUG-002) instead of throwing out of the browser's
 * setRequestHeader.
 *
 * This is audit evidence, not a sanitized user-facing field — decode must
 * FAIL CLOSED. Node's base64/UTF-8 decoders are both lenient by design
 * (invalid base64 characters are silently dropped; invalid UTF-8 byte
 * sequences are silently replaced with U+FFFD) — left unchecked, a
 * corrupted or tampered header could decode into a plausible-looking but
 * WRONG reason instead of failing. Both stages are re-encoded and compared
 * byte-for-byte against the input to catch that class of silent mangling;
 * PlatformImpersonationReadOnlyGuard treats any decode failure identically
 * to a missing header — reject the elevated write.
 */

// A canonical (browser-btoa-produced) base64 string is always a multiple of
// 4 chars long and drawn from this exact alphabet, with 0-2 '=' padding
// chars only at the very end.
const BASE64_CANONICAL_RE = /^[A-Za-z0-9+/]*={0,2}$/;

// Generous upper bound on the ENCODED header length, checked before any
// decode work. base64 is ~4/3 the byte length; even a 500-UTF-16-char reason
// where every character is an astral-plane code point (4 UTF-8 bytes each,
// via surrogate pairs — worst case ~2 UTF-16 units per codepoint so ~250
// codepoints -> 1000 bytes) stays well under this. This is a DoS/cost guard,
// not the authoritative length policy — MIN_REASON/MAX_REASON in the guard
// enforce the real 10-500 character contract on the DECODED text.
const MAX_ENCODED_LENGTH = 4000;

/**
 * Decodes a base64-transported X-Impersonation-Reason header value.
 * Returns `null` on ANY malformed, oversized, or corrupted input — callers
 * must treat `null` as "no valid reason supplied" and fail closed.
 */
export function decodeImpersonationReason(headerValue: string): string | null {
  if (!headerValue) return null;
  if (headerValue.length > MAX_ENCODED_LENGTH) return null;
  if (headerValue.length % 4 !== 0) return null;
  if (!BASE64_CANONICAL_RE.test(headerValue)) return null;

  const decodedBytes = Buffer.from(headerValue, 'base64');
  // Buffer.from(..., 'base64') never throws — it silently drops characters
  // outside the base64 alphabet. Re-encoding and comparing catches any input
  // that "decoded" into something shorter/different than what was sent.
  if (decodedBytes.toString('base64') !== headerValue) return null;

  const text = decodedBytes.toString('utf-8');
  // Buffer#toString('utf-8') never throws either — invalid byte sequences
  // are replaced with U+FFFD. Re-encoding the decoded TEXT and comparing
  // bytes catches any input whose bytes were not valid UTF-8.
  if (!Buffer.from(text, 'utf-8').equals(decodedBytes)) return null;

  return text;
}
