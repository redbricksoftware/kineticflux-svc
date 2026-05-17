import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreatePlatformEventLog1780100000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "platform_event_logs" (
        "id" uuid PRIMARY KEY DEFAULT uuidv7(),
        "occurredAt" timestamptz NOT NULL,
        "eventName" varchar(128) NOT NULL,
        "organizationId" uuid NULL,
        "actorUserId" uuid NULL,
        "payload" jsonb NOT NULL,
        "redactionStatus" varchar(16) NOT NULL DEFAULT 'redacted'
      )
    `);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_pel_occurred_at" ON "platform_event_logs" ("occurredAt" DESC)`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_pel_event_name_occurred_at" ON "platform_event_logs" ("eventName", "occurredAt" DESC)`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_pel_org_occurred_at" ON "platform_event_logs" ("organizationId", "occurredAt" DESC)`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_pel_actor_occurred_at" ON "platform_event_logs" ("actorUserId", "occurredAt" DESC)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "platform_event_logs"`);
  }
}
