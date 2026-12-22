import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateAssistTurnLeases1781330000000 implements MigrationInterface {
  name = 'CreateAssistTurnLeases1781330000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "assist_turn_leases" (
        "organizationId" uuid NOT NULL,
        "subjectId" uuid NOT NULL,
        "holder" uuid NOT NULL,
        "expiresAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        CONSTRAINT "pk_assist_turn_leases" PRIMARY KEY ("organizationId", "subjectId")
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "assist_turn_leases"`);
  }
}
