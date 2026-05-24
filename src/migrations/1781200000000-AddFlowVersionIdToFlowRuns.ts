import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddFlowVersionIdToFlowRuns1781200000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_runs" ADD COLUMN "flowVersionId" uuid;`);
    await queryRunner.query(`ALTER TABLE "flow_runs" ADD CONSTRAINT "FK_flow_runs_flowVersionId" FOREIGN KEY ("flowVersionId") REFERENCES "flow_versions"("flowVersionId") ON DELETE SET NULL;`);
    await queryRunner.query(`CREATE INDEX "IX_flow_runs_flowVersionId" ON "flow_runs" ("flowVersionId");`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IX_flow_runs_flowVersionId";`);
    await queryRunner.query(`ALTER TABLE "flow_runs" DROP CONSTRAINT IF EXISTS "FK_flow_runs_flowVersionId";`);
    await queryRunner.query(`ALTER TABLE "flow_runs" DROP COLUMN IF EXISTS "flowVersionId";`);
  }
}
