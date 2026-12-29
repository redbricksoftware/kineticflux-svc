/**
 * The hosts of ADP by region. One choice sets both, because a token of one region is of no use in the other.
 * The runner offers the choice and has the same table, with the sources:
 * runner/src/connectors/adp/adp-regions.ts.
 */
const ADP_REGIONS = {
  na: { apiHost: 'api.adp.com', accountsHost: 'accounts.adp.com' },
  eu: { apiHost: 'api.eu.adp.com', accountsHost: 'accounts.eu.adp.com' },
} as const;

export type AdpRegion = keyof typeof ADP_REGIONS;

/** A connection from before there was a choice has none: it always went to North America. */
export const DEFAULT_ADP_REGION: AdpRegion = 'na';

/**
 * The metadata of a saved connection, with the region that it is used with. Without this, the first edit that
 * names the region would count as a new address, for which all secrets have to be entered again (D70).
 * One without a secret was never used, so there the region stays open and has to be chosen.
 */
export function withSavedAdpRegion<M extends Record<string, unknown> | null>(vendor: string, secretRefId: string | null, metadata: M): M {
  if (vendor !== 'adp' || !secretRefId || metadata?.['region']) return metadata;
  return { ...metadata, region: DEFAULT_ADP_REGION } as unknown as M;
}

export const isAdpRegion = (value: string): value is AdpRegion => Object.hasOwn(ADP_REGIONS, value);
export const adpTokenUrl = (region: AdpRegion): string => `https://${ADP_REGIONS[region].accountsHost}/auth/oauth/v2/token`;
export const adpApiBase = (region: AdpRegion): string => `https://${ADP_REGIONS[region].apiHost}`;
