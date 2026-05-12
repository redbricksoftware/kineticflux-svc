import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddFlowRunTriggerId1779500000000 implements MigrationInterface {
  name = 'AddFlowRunTriggerId1779500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_runs" ADD COLUMN "triggerId" uuid NULL`);
    await queryRunner.query(`
      ALTER TABLE "flow_runs"
      ADD CONSTRAINT "FK_flow_runs_trigger"
      FOREIGN KEY ("triggerId") REFERENCES "triggers"("triggerId") ON DELETE SET NULL ON UPDATE NO ACTION
    `);
    await queryRunner.query(`CREATE INDEX "IX_flow_runs_trigger_enqueued" ON "flow_runs" ("triggerId", "enqueuedAt" DESC)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IX_flow_runs_trigger_enqueued"`);
    await queryRunner.query(`ALTER TABLE "flow_runs" DROP CONSTRAINT "FK_flow_runs_trigger"`);
    await queryRunner.query(`ALTER TABLE "flow_runs" DROP COLUMN "triggerId"`);
  }
}
