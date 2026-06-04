import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddRunProvenanceColumns1780235865000 implements MigrationInterface {
  name = 'AddRunProvenanceColumns1780235865000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_runs" ADD COLUMN IF NOT EXISTS "runnerVersion" text`);
    await queryRunner.query(`ALTER TABLE "flow_runs" ADD COLUMN IF NOT EXISTS "runnerInstanceId" text`);
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" ADD COLUMN IF NOT EXISTS "componentVersion" integer`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" DROP COLUMN IF EXISTS "componentVersion"`);
    await queryRunner.query(`ALTER TABLE "flow_runs" DROP COLUMN IF EXISTS "runnerInstanceId"`);
    await queryRunner.query(`ALTER TABLE "flow_runs" DROP COLUMN IF EXISTS "runnerVersion"`);
  }
}
