import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * How many model calls have a price that is not known. Their cost is written as 0, so
 * without this a run that cost money looks like one that was free. (web-928)
 *
 * Runs of before keep 0: what they lacked was never stored.
 */
export class AddUnpricedCallCount1781460000000 implements MigrationInterface {
  name = 'AddUnpricedCallCount1781460000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const table of ['flow_run_vertex_results', 'flow_runs']) await queryRunner.query(`ALTER TABLE "${table}" ADD COLUMN "unpricedCallCount" integer NOT NULL DEFAULT 0`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of ['flow_runs', 'flow_run_vertex_results']) await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN "unpricedCallCount"`);
  }
}
