import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreatePlatformAuditLog1779900000001 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "platform_audit_logs" (
        "id" uuid PRIMARY KEY DEFAULT uuidv7(),
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "actorUserId" uuid NOT NULL,
        "actorRole" varchar(32) NOT NULL,
        "action" varchar(128) NOT NULL,
        "targetOrgId" uuid NULL,
        "targetResourceType" varchar(32) NULL,
        "targetResourceId" varchar(128) NULL,
        "metadata" jsonb NULL
      )
    `);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_platform_audit_created_at" ON "platform_audit_logs" ("createdAt" DESC)`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_platform_audit_actor" ON "platform_audit_logs" ("actorUserId", "createdAt" DESC)`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_platform_audit_target_org" ON "platform_audit_logs" ("targetOrgId", "createdAt" DESC)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "platform_audit_logs"`);
  }
}
