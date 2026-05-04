import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddFlowRunHashesAndSeedOutputs1777863999672 implements MigrationInterface {
  name = 'AddFlowRunHashesAndSeedOutputs1777863999672';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "FlowRuns"
        ADD COLUMN IF NOT EXISTS "vertexConfigHashes" jsonb NULL,
        ADD COLUMN IF NOT EXISTS "seedOutputs" jsonb NULL
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "FlowRuns" DROP COLUMN IF EXISTS "seedOutputs"`);
    await queryRunner.query(`ALTER TABLE "FlowRuns" DROP COLUMN IF EXISTS "vertexConfigHashes"`);
  }
}
