import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * S14 HIGH-3: Add userId index to refresh_token_sessions.
 *
 * The refresh_token_sessions table previously only indexed jtiSha256 (unique).
 * The userId FK had no index, making every "logout-everywhere" (password change,
 * tokenVersion bump) and "list sessions for user" query a full sequential scan.
 *
 * NOTE: Using a plain CREATE INDEX (not CONCURRENTLY) because TypeORM migrations
 * run inside a transaction and CONCURRENTLY is not permitted within a transaction.
 * Pre-launch DB has no live traffic so plain is safe.
 *
 * Audit ref: 2026-05-29-shared-dto.md HIGH-3
 */
export class AddRefreshTokenSessionUserIdIndex1780235862000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE INDEX "idx_refresh_token_sessions_user_id"
        ON public.refresh_token_sessions ("userId")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP INDEX IF EXISTS public."idx_refresh_token_sessions_user_id"
    `);
  }
}
