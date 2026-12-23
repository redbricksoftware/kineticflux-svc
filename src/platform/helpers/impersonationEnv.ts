/**
 * Parse a numeric impersonation env var. Throws if the raw value is set but is
 * not a number above 0, so a typo in deployment config fails loudly rather than
 * silently producing Invalid Date expiries or sessions that are over at once.
 */
export function parseImpersonationEnvInt(key: string, defaultValue: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Env var ${key} must be a positive finite number; got: "${raw}"`);
  }
  return parsed;
}
