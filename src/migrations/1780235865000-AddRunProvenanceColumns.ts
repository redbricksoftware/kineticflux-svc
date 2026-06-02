import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddRunProvenanceColumns1780235865000 implements MigrationInterface {
  name = 'AddRunProvenanceColumns1780235865000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_runs" ADD COLUMN "runnerVersion" text`);
    await queryRunner.query(`ALTER TABLE "flow_runs" ADD COLUMN "runnerInstanceId" text`);
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" ADD COLUMN "componentVersion" integer`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" DROP COLUMN "componentVersion"`);
    await queryRunner.query(`ALTER TABLE "flow_runs" DROP COLUMN "runnerInstanceId"`);
    await queryRunner.query(`ALTER TABLE "flow_runs" DROP COLUMN "runnerVersion"`);
  }
}
