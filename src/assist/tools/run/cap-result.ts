/** Cap a tool result fed to the LLM so a giant payload can't blow the context/budget. */
export function capResult<T>(value: T, maxBytes = 8_192): T | { truncated: true; preview: string } {
  const json = JSON.stringify(value) ?? '';
  if (json.length <= maxBytes) return value;
  return { truncated: true, preview: json.slice(0, maxBytes) };
}
