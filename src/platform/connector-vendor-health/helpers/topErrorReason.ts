/**
 * Pick the max-count error key from a string→count map. Ties broken by
 * lexicographically-ascending key for deterministic output. Returns null
 * when the map is empty.
 *
 * Used by VendorBreakdownProbe to compute each vendor's dominant error
 * label after folding raw GROUP BY rows into (vendor → errorKey → count)
 * buckets.
 */
export function topErrorReason(counts: Map<string, number>): string | null {
  if (counts.size === 0) return null;
  let best: string | null = null;
  let bestN = -1;
  for (const [key, n] of counts) {
    if (n > bestN || (n === bestN && best !== null && key < best)) {
      best = key;
      bestN = n;
    }
  }
  return best;
}
