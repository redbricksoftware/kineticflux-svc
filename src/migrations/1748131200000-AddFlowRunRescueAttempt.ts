import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddFlowRunRescueAttempt1748131200000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE flow_runs ADD COLUMN rescue_attempt smallint NOT NULL DEFAULT 0`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE flow_runs DROP COLUMN rescue_attempt`);
  }
}
