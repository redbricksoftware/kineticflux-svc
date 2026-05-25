import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddFlowRunVertexResultIdDefault1782100000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE flow_run_vertex_results ALTER COLUMN "flowRunVertexResultId" SET DEFAULT gen_random_uuid();`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE flow_run_vertex_results ALTER COLUMN "flowRunVertexResultId" DROP DEFAULT;`);
  }
}
