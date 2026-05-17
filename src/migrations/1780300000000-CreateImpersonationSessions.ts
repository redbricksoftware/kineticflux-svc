import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateImpersonationSessions1780300000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "impersonation_sessions" (
        "id" uuid PRIMARY KEY DEFAULT uuidv7(),
        "adminUserId" uuid NOT NULL,
        "targetUserId" uuid NOT NULL,
        "targetOrgId" uuid NOT NULL,
        "reason" text NOT NULL,
        "startedAt" timestamptz NOT NULL,
        "expiresAt" timestamptz NOT NULL,
        "lastActivityAt" timestamptz NOT NULL,
        "endedAt" timestamptz NULL,
        "endReason" varchar(16) NULL
      )
    `);
    // Partial UNIQUE index — at most one ACTIVE session per admin. The start
    // service relies on this for race-on-start safety; concurrent inserts
    // collide on the index and the second one fails with a unique violation.
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "idx_imp_session_admin_active"
        ON "impersonation_sessions" ("adminUserId")
        WHERE "endedAt" IS NULL
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_imp_session_admin_started"
        ON "impersonation_sessions" ("adminUserId", "startedAt" DESC)
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_imp_session_target_org_started"
        ON "impersonation_sessions" ("targetOrgId", "startedAt" DESC)
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "impersonation_sessions"`);
  }
}
