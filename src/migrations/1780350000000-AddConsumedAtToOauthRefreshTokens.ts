import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds `oauth_refresh_tokens.consumedAt` (nullable timestamptz) — mirrors
 * `@kineticflux/shared-dto`'s `OAuthRefreshToken.consumedAt` column exactly
 * (shared-dto v0.0.242). Backs SVC-SEC-112 multi-generation refresh-token-reuse
 * detection: `rotateRefreshToken` now SOFT-consumes (stamps `consumedAt = now()`
 * under a `consumedAt IS NULL` CAS guard) and RETAINS the row as a tombstone
 * instead of hard-DELETEing it, so a replay of a token rotated any number of
 * generations ago is still detectable as reuse.
 *
 * NULL = live. No new index: the reuse-check reads `consumedAt` off the row it
 * finds by `tokenSha256` (already uniquely indexed), and the daily `OauthGcService`
 * sweep still prunes tombstones by their natural `expiresAt` (unchanged). Plain,
 * non-partitioned table, so a bare `ADD COLUMN` suffices.
 */
export class AddConsumedAtToOauthRefreshTokens1780350000000 implements MigrationInterface {
  name = 'AddConsumedAtToOauthRefreshTokens1780350000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "oauth_refresh_tokens" ADD COLUMN IF NOT EXISTS "consumedAt" timestamptz`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "oauth_refresh_tokens" DROP COLUMN IF EXISTS "consumedAt"`);
  }
}
