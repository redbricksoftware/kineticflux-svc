const KNOWN_BAD_LITERALS: ReadonlySet<string> = new Set([
  'changeme',
  'dev-access-secret',
  'dev-refresh-secret',
  'local-dev-access-secret',
  'local-dev-refresh-secret',
]);

const MIN_SECRET_LENGTH = 32;

function assertSecret(name: string, value: string | undefined): void {
  if (!value) {
    throw new Error(`FATAL: ${name} must be set in production.`);
  }
  if (KNOWN_BAD_LITERALS.has(value)) {
    throw new Error(`FATAL: ${name} is an insecure default value. Set it to a strong random secret in production.`);
  }
  if (value.length < MIN_SECRET_LENGTH) {
    throw new Error(`FATAL: ${name} must be at least ${MIN_SECRET_LENGTH} chars in production (got ${value.length}).`);
  }
}

/**
 * Refuse to boot in production if JWT signing secrets are missing, default,
 * or too short. Mirrors assertVaultProductionConfig.
 */
export function assertAuthProductionConfig(): void {
  if (process.env.NODE_ENV !== 'production') return;
  assertSecret('JWT_ACCESS_SECRET', process.env.JWT_ACCESS_SECRET);
  assertSecret('JWT_REFRESH_SECRET', process.env.JWT_REFRESH_SECRET);
}
