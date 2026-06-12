/**
 * Pure recursive placeholder→real-id substitution for a persisted FlowRun.result.
 *
 * svc-local copy of the runner's `substituteArtifactPlaceholders`
 * (runner/src/artifact-store/substituteArtifactPlaceholders.ts). svc CANNOT
 * import the runner-worker version — that lives behind the engine/worker
 * boundary and dragging it in would pull the runner's transitive deps into svc.
 * The two implementations are intentionally identical in behavior; if one
 * changes, change both. (61-F1)
 *
 * Walks every value in `result` and replaces any string that exactly matches a
 * substitution key with the mapped real `runArtifactId`. Recurses into nested
 * objects and arrays. Non-string scalars and unrelated strings pass through
 * unchanged. Returns a new structure; the input is untouched.
 *
 * Idempotent by construction: a value that no longer contains a given
 * placeholder is a no-op (Map.get(value) ?? value).
 */
export function substituteArtifactPlaceholders(
  value: unknown,
  substitutions: ReadonlyMap<string, string>,
): unknown {
  if (typeof value === 'string') {
    return substitutions.get(value) ?? value;
  }
  if (Array.isArray(value)) {
    return value.map((v) => substituteArtifactPlaceholders(v, substitutions));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = substituteArtifactPlaceholders(v, substitutions);
    }
    return out;
  }
  return value;
}
