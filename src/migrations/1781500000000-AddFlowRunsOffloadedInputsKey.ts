import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Where svc put the inputs of a run on an agent, when they are too large for the row (svc-1021-02,
 * svc-1021-04). Before, a `$ref` in the inputs said it, which the caller of a run can also send.
 *
 * Nullable and without a default, so no row is rewritten. A run from before keeps null, and is still
 * read by the note that svc left in its inputs (PayloadOffloadService.inputsOf). An older svc and the
 * runner, which do not know the column, are not disturbed by it.
 */
export class AddFlowRunsOffloadedInputsKey1781500000000 implements MigrationInterface {
  name = 'AddFlowRunsOffloadedInputsKey1781500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_runs" ADD COLUMN "offloadedInputsKey" text`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_runs" DROP COLUMN "offloadedInputsKey"`);
  }
}
