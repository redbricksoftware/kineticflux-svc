import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateImpersonationElevations1780300000001 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "impersonation_elevations" (
        "id" uuid PRIMARY KEY DEFAULT uuidv7(),
        "sessionId" uuid NOT NULL REFERENCES "impersonation_sessions"("id") ON DELETE CASCADE,
        "requestedAt" timestamptz NOT NULL,
        "method" varchar(8) NOT NULL,
        "route" varchar(256) NOT NULL,
        "routeParams" jsonb NULL,
        "reason" text NOT NULL,
        "outcome" varchar(16) NOT NULL
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_imp_elev_session_requested"
        ON "impersonation_elevations" ("sessionId", "requestedAt" DESC)
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "impersonation_elevations"`);
  }
}
