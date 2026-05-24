import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Create trigger_poll_cursors table and add POLLING to the flow_runs.triggeredBy enum.
 *
 * ALTER TYPE … ADD VALUE cannot run inside a transaction, so `transaction = false`
 * is required. The CREATE TABLE runs in the same no-transaction block — harmless
 * since Postgres DDL is auto-committed anyway.
 */
export class CreateTriggerPollCursors1781300000000 implements MigrationInterface {
  transaction = false;

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Add POLLING to the triggeredBy postgres enum. IF NOT EXISTS guard is
    // idempotent when synchronize has already added it in a LOCAL env.
    await queryRunner.query(
      `ALTER TYPE "public"."flow_runs_triggeredby_enum" ADD VALUE IF NOT EXISTS 'POLLING'`,
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "trigger_poll_cursors" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "triggerId" uuid NOT NULL,
        "cursorValue" text,
        "organizationId" uuid NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_trigger_poll_cursors" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_trigger_poll_cursors_triggerId" UNIQUE ("triggerId"),
        CONSTRAINT "FK_trigger_poll_cursors_triggerId" FOREIGN KEY ("triggerId")
          REFERENCES "triggers"("triggerId") ON DELETE CASCADE,
        CONSTRAINT "FK_trigger_poll_cursors_organizationId" FOREIGN KEY ("organizationId")
          REFERENCES "organizations"("organizationId") ON DELETE CASCADE
      )
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IX_trigger_poll_cursors_organizationId"
        ON "trigger_poll_cursors" ("organizationId")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IX_trigger_poll_cursors_organizationId"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "trigger_poll_cursors"`);
    // No DROP VALUE for postgres enums — POLLING remains in the enum type.
  }
}
