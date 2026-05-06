import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddTemplateAiColumns1777950000000 implements MigrationInterface {
  name = 'AddTemplateAiColumns1777950000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "templates" ADD COLUMN "aiSummary" text`);
    await queryRunner.query(`ALTER TABLE "templates" ADD COLUMN "aiUsageNotes" text`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "templates" DROP COLUMN "aiUsageNotes"`);
    await queryRunner.query(`ALTER TABLE "templates" DROP COLUMN "aiSummary"`);
  }
}
