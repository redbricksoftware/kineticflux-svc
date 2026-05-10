import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Replace `refresh_token_sessions.refreshTokenHash` (bcrypt cost-12 hash of
 * the JTI) with `jtiSha256` (sha256 hex of the JTI), unique-indexed.
 *
 * Why: refresh validation looped over every session for the user and
 * `bcrypt.compare`d the JTI against each one (O(N × 250ms)). On a hot test
 * DB with ~100 accumulated sessions per user, /auth/refresh_token took
 * 25–60s and the SPA bootstrap timed out. sha256 + a unique index turns
 * the lookup into O(1).
 *
 * Security: sha256 is one-way; with the JTI carrying 122 bits of entropy
 * (UUIDv4), a DB dump cannot be brute-forced into a usable JTI, so the
 * "DB-leak ≠ session-takeover" property is preserved.
 *
 * Existing sessions are dropped — their bcrypt-only hash carries no JTI
 * we can rederive into the new column. Pre-launch this is acceptable; all
 * users simply log in again.
 */
export class RefreshSessionJtiSha2561779200000000 implements MigrationInterface {
  name = 'RefreshSessionJtiSha2561779200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Old hash format is incompatible — wipe all sessions before swapping
    // columns. Forces every active session to log in again.
    await queryRunner.query(`TRUNCATE TABLE "refresh_token_sessions"`);

    await queryRunner.query(
      `ALTER TABLE "refresh_token_sessions" DROP COLUMN IF EXISTS "refreshTokenHash"`,
    );
    await queryRunner.query(
      `ALTER TABLE "refresh_token_sessions" ADD COLUMN "jtiSha256" varchar(64) NOT NULL`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_refresh_token_sessions_jtiSha256" ON "refresh_token_sessions" ("jtiSha256")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Reverting also wipes sessions — there's no path back to bcrypt(jti)
    // from sha256(jti), and no path back to the original JTI either.
    await queryRunner.query(`TRUNCATE TABLE "refresh_token_sessions"`);

    await queryRunner.query(
      `DROP INDEX IF EXISTS "IDX_refresh_token_sessions_jtiSha256"`,
    );
    await queryRunner.query(
      `ALTER TABLE "refresh_token_sessions" DROP COLUMN IF EXISTS "jtiSha256"`,
    );
    await queryRunner.query(
      `ALTER TABLE "refresh_token_sessions" ADD COLUMN "refreshTokenHash" varchar NOT NULL`,
    );
  }
}
