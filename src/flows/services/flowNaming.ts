const MAX_FLOW_NAME_LENGTH = 255;

/**
 * Computes the name for a duplicated flow.
 *
 * - A trailing parenthesized integer ` (N)` is incremented; otherwise ` (1)` is
 *   appended.
 * - Keeps bumping the counter until the candidate is not already in
 *   `existingNames` (the org's current flow names).
 * - Truncates the base so the result stays within MAX_FLOW_NAME_LENGTH.
 */
export function computeDuplicateName(sourceName: string, existingNames: ReadonlySet<string>): string {
  const trailing = /^(.*?)\s*\((\d+)\)\s*$/.exec(sourceName);
  const base = (trailing ? trailing[1] : sourceName).trimEnd();
  let n = trailing ? parseInt(trailing[2], 10) + 1 : 1;

  for (;;) {
    const suffix = ` (${n})`;
    const maxBaseLen = MAX_FLOW_NAME_LENGTH - suffix.length;
    const trimmedBase = base.length > maxBaseLen ? base.slice(0, maxBaseLen).trimEnd() : base;
    const candidate = `${trimmedBase}${suffix}`;
    if (!existingNames.has(candidate)) return candidate;
    n += 1;
  }
}
