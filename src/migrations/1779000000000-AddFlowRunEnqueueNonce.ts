import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * SECURITY (audit runner-M2): per-run opaque nonce on FlowRun.
 *
 * Verified by the runner before processing a BullMQ job. A Redis-level
 * attacker who replays a job payload cannot forge the nonce; a freshly
 * enqueued legitimate job always carries a fresh value.
 */
export class AddFlowRunEnqueueNonce1779000000000 implements MigrationInterface {
  name = 'AddFlowRunEnqueueNonce1779000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "flow_runs"
      ADD COLUMN "enqueueNonce" text
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_runs" DROP COLUMN IF EXISTS "enqueueNonce"`);
  }
}
