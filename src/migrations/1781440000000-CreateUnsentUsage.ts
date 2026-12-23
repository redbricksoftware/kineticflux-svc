import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Usage that token-svc has not taken yet, so that an outage or a missing price loses none of it. (D105) */
export class CreateUnsentUsage1781440000000 implements MigrationInterface {
  name = 'CreateUnsentUsage1781440000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "unsent_usage" (
        "organizationId" uuid NOT NULL,
        "idempotencyKey" text NOT NULL,
        "vendor" text NOT NULL,
        "model" text NOT NULL,
        "body" jsonb NOT NULL,
        "attempts" integer NOT NULL DEFAULT 0,
        "nextAttemptAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        "lastFailure" text,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "pk_unsent_usage" PRIMARY KEY ("organizationId", "idempotencyKey")
      )
    `);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_unsent_usage_next_attempt" ON "unsent_usage" ("nextAttemptAt")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const [{ some }] = (await queryRunner.query(`SELECT EXISTS (SELECT 1 FROM "unsent_usage") AS some`)) as Array<{ some: boolean }>;
    if (some) throw new Error('unsent_usage still holds usage that token-svc has not taken: it would never be charged.');
    await queryRunner.query(`DROP TABLE IF EXISTS "unsent_usage"`);
  }
}
