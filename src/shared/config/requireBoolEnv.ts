/**
 * Parse a yes/no env var, FAIL-CLOSED on a malformed value: like `requirePosIntEnv`, a
 * typo stops svc at its start instead of silently meaning one of the two. Blank is unset,
 * as for TRUST_PROXY, because deployment files often pass on an empty variable.
 */
export function requireBoolEnv(name: string, raw: string | undefined, fallback: boolean): boolean {
  const value = raw?.trim().toLowerCase();
  if (!value) return fallback;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`Invalid ${name}="${raw}": expected true or false. Refusing to start rather than run with a silently-wrong value.`);
}
