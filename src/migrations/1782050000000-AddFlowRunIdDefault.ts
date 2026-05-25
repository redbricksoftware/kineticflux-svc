import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddFlowRunIdDefault1782050000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE flow_runs ALTER COLUMN "flowRunId" SET DEFAULT uuidv7();`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE flow_runs ALTER COLUMN "flowRunId" DROP DEFAULT;`);
  }
}
