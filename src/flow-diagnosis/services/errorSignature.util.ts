import { createHash } from 'node:crypto';

// AUTODIAG task 2: normalizes an error message by stripping volatile tokens
// (uuids, timestamps, urls, bare numbers) so two occurrences of "the same"
// failure (different run ids, retry counts, timestamps) hash to the same
// signature. Order matters: uuid/timestamp/url patterns must run before the
// generic digit-collapse, or their digits would already be replaced with
// '<n>' first and the more specific patterns would no longer match.
//
// Truncated-id fragments (e.g. "3f2a…" — a request/trace id elided for log
// brevity) are NOT full dashed uuids and are NOT pure digit runs (they mix
// hex letters and digits), so neither the uuid pattern nor the \b\d+\b
// digit-collapse touches them — \b\d+\b specifically requires a word
// boundary immediately after the digit run, which a following hex letter
// (word char) defeats. A dedicated pattern catches "N+ hex chars directly
// followed by an ellipsis" — the ellipsis is the actual truncation signal,
// which keeps this from over-matching ordinary all-hex-letter English words
// (face, cafe, dead, ...) that never appear elided mid-sentence like that.
const VOLATILE = [
  [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>'],
  [/\b[0-9a-f]{3,}(?:…|\.\.\.)/gi, '<id>'],
  [/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, '<ts>'],
  [/https?:\/\/\S+/g, '<url>'],
  // Ids that vendors put into their messages. `req_011CabC…`, `ch_3Nq…`: letters and
  // digits after a short prefix. The digit and the letter keep codes such as
  // `invalid_request_error` and names of models apart from them. (svc-052-05)
  [/\b[a-z]{2,10}_(?=[a-z]*\d)(?=\d*[a-z])[a-z0-9]{8,}\b/gi, '<id>'],
  // Hexadecimal: a uuid without dashes, the parts of a trace id.
  [/\b(?=[a-f]*\d)(?=\d*[a-f])[0-9a-f]{8,}\b/gi, '<id>'],
  // `8GH2KD93JQ01`: long, with a letter after a digit. Not `customfield1`.
  [/\b(?=[a-z0-9]{12,}\b)[a-z]*\d+[a-z][a-z0-9]*\b/gi, '<id>'],
  // Also 1.5, 10,000 and 1532ms.
  [/\b\d+(?:[.,]\d+)*(?:ns|us|ms|s|m|h|d|b|kb|mb|gb|kib|mib|gib)?\b/gi, '<n>'],
] as const;

export function normalizeErrorMessage(message: string | null | undefined): string {
  let m = (message ?? '').slice(0, 2000);
  for (const [re, sub] of VOLATILE) m = m.replace(re, sub);
  return m.trim().toLowerCase();
}

export function computeErrorSignature(input: { errorType?: string | null; errorCode?: string | null; message?: string | null; failingVertices: Array<{ vertexId: string; componentId: string; errorCode: string | null }> }): string {
  // Once each: how many iterations of a loop failed is not what the error is
  // (svc-051-05). Sorted, so that the order they failed in is not either.
  const vertices = [...new Set(input.failingVertices.map((v) => `${v.vertexId}|${v.componentId}|${v.errorCode ?? ''}`))].sort().join(';');
  const identity = [input.errorType ?? '', input.errorCode ?? '', vertices, normalizeErrorMessage(input.message)].join('\n');
  return createHash('sha256').update(identity).digest('hex');
}
