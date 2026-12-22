import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The attempt of a run that has written nothing yet, so that the runner's reaper may
 * repeat it when its worker is lost (see FlowRun.unwrittenNonce).
 *
 * NULL means "may have written", which is right for every row that exists. Must be
 * applied before a runner that knows the column starts: it sets it on every claim.
 */
export class AddFlowRunsUnwrittenNonce1781280000000 implements MigrationInterface {
  name = 'AddFlowRunsUnwrittenNonce1781280000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_runs" ADD COLUMN "unwrittenNonce" text`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_runs" DROP COLUMN "unwrittenNonce"`);
  }
}
