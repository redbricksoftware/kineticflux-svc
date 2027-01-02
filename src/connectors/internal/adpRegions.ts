/** A connection from before there was a choice has none: it always went to North America. */
export const DEFAULT_ADP_REGION = 'na';

/**
 * The metadata of a saved connection, with the region that it is used with. Without this, the first edit that
 * names the region would count as a new address, for which all secrets have to be entered again (D70).
 * One without a secret was never used, so there the region stays open and has to be chosen.
 */
export function withSavedAdpRegion<M extends Record<string, unknown> | null>(vendor: string, secretRefId: string | null, metadata: M): M {
  if (vendor !== 'adp' || !secretRefId || metadata?.['region']) return metadata;
  return { ...metadata, region: DEFAULT_ADP_REGION } as unknown as M;
}
