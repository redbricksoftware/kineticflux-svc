import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The runs that the deletion of their flow has cancelled and whose `run.cancelled` has
 * not been sent. A row is written in the statement that cancels the run and removed when
 * its listeners have done their work, so that a server which stops in between loses none (svc-927-02).
 * See runsOfDeletedFlows.ts.
 */
export class CreatePendingRunCancelEvents1781320000000 implements MigrationInterface {
  name = 'CreatePendingRunCancelEvents1781320000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "pending_run_cancel_events" (
      "flowRunId" uuid PRIMARY KEY,
      "organizationId" uuid NOT NULL REFERENCES "organizations"("organizationId") ON DELETE CASCADE,
      "flowId" uuid NOT NULL,
      "flowName" text,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "claimedAt" timestamptz
    )`);
    await queryRunner.query(`CREATE INDEX "IDX_pending_run_cancel_events_organizationId" ON "pending_run_cancel_events" ("organizationId")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "pending_run_cancel_events"`);
  }
}
