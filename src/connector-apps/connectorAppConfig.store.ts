/**
 * Process-local snapshot of the platform's connector OAuth-app registrations.
 *
 * A plain module rather than a Nest provider on purpose: the consumer is the
 * SYNCHRONOUS `envOr` chokepoint on the abstract OAuth connector base, which is
 * constructed outside the DI graph. Injecting a service there would churn all
 * 23 subclass constructors and their specs for no behavioural gain.
 *
 * `ConnectorAppConfigService` owns the write side (boot load, TTL sweep,
 * mutation events); everything else reads.
 */

export interface ConnectorAppRecord {
  vendor: string;
  enabled: boolean;
  clientId?: string;
  clientSecret?: string;
  signingSecret?: string;
  redirectUri?: string;
  config?: Record<string, unknown>;
}

/** Store-first resolution for OAuth env-var names. */
export type ConnectorAppEnvResolution = { kind: 'value'; value: string } | { kind: 'disabled' } | { kind: 'miss' };

const SUFFIX_TO_FIELD = [
  ['_OAUTH_CLIENT_ID', 'clientId'],
  ['_OAUTH_CLIENT_SECRET', 'clientSecret'],
  ['_OAUTH_REDIRECT_URI', 'redirectUri'],
] as const;

/**
 * Explicit registration, not a lowercase heuristic — multi-word env prefixes
 * (POWER_BI_…) don't map mechanically to vendor slugs. Add a vendor here when
 * migrating it to the store; unmapped vendors resolve 'miss' → env fallback.
 */
const ENV_PREFIX_TO_VENDOR: Readonly<Record<string, string>> = {
  ZENDESK: 'zendesk',
  MONDAY: 'monday',
};

let snapshot: ReadonlyMap<string, ConnectorAppRecord> = new Map();

/** Publish a new snapshot. A full replace, never a merge — a deleted row must disappear. */
export function setConnectorAppSnapshot(records: ReadonlyMap<string, ConnectorAppRecord>): void {
  snapshot = records;
}

export function getConnectorAppRecord(vendor: string): ConnectorAppRecord | undefined {
  return snapshot.get(vendor);
}

export function resolveConnectorAppEnv(name: string): ConnectorAppEnvResolution {
  // State secrets sign OUR OAuth `state` parameter; they are not part of the
  // vendor's app registration and must never be served from the store.
  if (name.endsWith('_OAUTH_STATE_SECRET')) return { kind: 'miss' };
  for (const [suffix, field] of SUFFIX_TO_FIELD) {
    if (!name.endsWith(suffix)) continue;
    const vendor = ENV_PREFIX_TO_VENDOR[name.slice(0, -suffix.length)];
    if (!vendor) return { kind: 'miss' };
    const rec = snapshot.get(vendor);
    if (!rec) return { kind: 'miss' };
    // A disabled row means "this vendor is deliberately unconfigured" — distinct
    // from 'miss' so the caller skips the env fallback instead of silently
    // resurrecting the legacy env credentials the admin just turned off.
    if (!rec.enabled) return { kind: 'disabled' };
    const value = rec[field];
    return value ? { kind: 'value', value } : { kind: 'miss' };
  }
  return { kind: 'miss' };
}
