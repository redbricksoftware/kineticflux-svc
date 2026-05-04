const PATTERNS: RegExp[] = [
  /^sk_(test|live)_[A-Za-z0-9]{16,}$/,
  /^Bearer\s+\S{8,}$/i,
  /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/, // JWT-ish three-part
  /^pk_(test|live)_[A-Za-z0-9]{16,}$/, // Stripe publishable
  /^xox[baprs]-[A-Za-z0-9-]{10,}$/, // Slack tokens
  /^ghp_[A-Za-z0-9]{36,}$/, // GitHub classic PAT
  /^AKIA[A-Z0-9]{16}$/, // AWS access key ID
  /^AIzaSy[A-Za-z0-9_-]{33}$/, // Google API key
  /^github_pat_[A-Za-z0-9_]{82}$/, // GitHub fine-grained PAT
];

/**
 * Returns true when `value` matches a pattern that strongly suggests it is a
 * raw secret. Used by set_field_value to reject LLM-proposed values that
 * smell like secrets — the LLM should use request_user_input instead.
 *
 * Input is trimmed before matching so leading/trailing whitespace does not
 * defeat the anchored regexes.
 */
export function looksLikeSecret(value: string): boolean {
  if (typeof value !== 'string') return false;
  return PATTERNS.some((rx) => rx.test(value.trim()));
}
