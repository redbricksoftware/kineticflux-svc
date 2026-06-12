/**
 * Cap a tool result fed to the LLM so a giant payload can't blow the context/budget.
 *
 * svc-07-F3: The parameter is named `maxChars` (UTF-16 code units), not bytes,
 * because JavaScript string `.length` counts UTF-16 code units. For ASCII-only
 * JSON payloads the counts are identical; for multi-byte content (emoji, CJK)
 * the actual byte size is larger than `maxChars` — but this is a soft
 * context-budget guard, not a hard byte boundary, so the approximation is
 * acceptable.  If true byte accuracy is required, use `Buffer.byteLength(json,'utf8')`.
 */
export function capResult<T>(value: T, maxChars = 8_192): T | { truncated: true; preview: string } {
  const json = JSON.stringify(value) ?? '';
  if (json.length <= maxChars) return value;
  return { truncated: true, preview: json.slice(0, maxChars) };
}
