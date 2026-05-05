import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddOrganizationIdToFlowSecretBindings1777926629230 implements MigrationInterface {
  name = 'AddOrganizationIdToFlowSecretBindings1777926629230';

  public async up(q: QueryRunner): Promise<void> {
    // 1. Add nullable so we can backfill before enforcing NOT NULL.
    await q.query(`ALTER TABLE "FlowSecretBindings" ADD COLUMN "organizationId" uuid`);

    // 2. Backfill from the parent Flow row. Cross-org join is intentional and
    //    safe — every binding row pairs to exactly one Flow.
    await q.query(`
      /* @cross-org: backfill FlowSecretBindings.organizationId from parent Flow */
      UPDATE "FlowSecretBindings" fsb
         SET "organizationId" = f."organizationId"
        FROM "Flows" f
       WHERE fsb."flowId" = f."flowId"
    `);

    // 3. Lock it down.
    await q.query(`ALTER TABLE "FlowSecretBindings" ALTER COLUMN "organizationId" SET NOT NULL`);

    // 4. FK + supporting index for tenant filtering.
    await q.query(`
      ALTER TABLE "FlowSecretBindings"
        ADD CONSTRAINT "FK_FlowSecretBindings_organizationId"
        FOREIGN KEY ("organizationId") REFERENCES "Organizations"("organizationId")
        ON DELETE NO ACTION ON UPDATE NO ACTION
    `);
    await q.query(`CREATE INDEX "IDX_FlowSecretBindings_organizationId" ON "FlowSecretBindings" ("organizationId")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS "public"."IDX_FlowSecretBindings_organizationId"`);
    await q.query(`ALTER TABLE "FlowSecretBindings" DROP CONSTRAINT IF EXISTS "FK_FlowSecretBindings_organizationId"`);
    await q.query(`ALTER TABLE "FlowSecretBindings" DROP COLUMN IF EXISTS "organizationId"`);
  }
}
