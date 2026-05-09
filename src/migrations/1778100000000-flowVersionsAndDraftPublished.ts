import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Migration: flowVersionsAndDraftPublished
 *
 * Creates the flow_versions table, adds version/lock columns to flows,
 * backfills synthetic v1 from existing Flow.data, wires both pointers
 * (publishedVersionId + draftVersionId), and drops Flow.data.
 *
 * ALL STEPS RUN IN A SINGLE TRANSACTION. If any step fails the whole
 * migration rolls back and Flow.data is left intact.
 *
 * Rollback notes (down()):
 * - Re-adds Flow.data, populates from the row pointed at by publishedVersionId
 *   (or highest versionNumber if pointer is NULL).
 * - Drops the five new columns from flows.
 * - Drops flow_versions table (CASCADE removes FK references).
 * - NOTE: The down() is provided for completeness. Pre-launch we always
 *   migrate forward; the down() is NOT exercised in CI.
 */
export class FlowVersionsAndDraftPublished1778100000000 implements MigrationInterface {
  name = 'FlowVersionsAndDraftPublished1778100000000';

  public async up(q: QueryRunner): Promise<void> {
    // 1. Create flow_versions table.
    await q.query(`
      CREATE TABLE IF NOT EXISTS "flow_versions" (
        "flowVersionId"   uuid        NOT NULL DEFAULT gen_random_uuid(),
        "organizationId"  uuid        NOT NULL,
        "flowId"          uuid        NOT NULL,
        "versionNumber"   integer     NOT NULL,
        "data"            jsonb       NOT NULL,
        "publishedAt"     timestamptz,
        "createdByUserId" uuid        NOT NULL,
        "createdDate"     timestamptz NOT NULL DEFAULT now(),
        "updatedDate"     timestamptz NOT NULL DEFAULT now(),
        "deletedDate"     timestamptz,
        CONSTRAINT "PK_flow_versions" PRIMARY KEY ("flowVersionId"),
        CONSTRAINT "FK_flow_versions_organization"
          FOREIGN KEY ("organizationId") REFERENCES "organizations"("organizationId"),
        CONSTRAINT "FK_flow_versions_flow"
          FOREIGN KEY ("flowId") REFERENCES "flows"("flowId") ON DELETE CASCADE,
        CONSTRAINT "FK_flow_versions_user"
          FOREIGN KEY ("createdByUserId") REFERENCES "users"("userId")
      )
    `);

    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UX_flow_versions_flow_versionNumber"
        ON "flow_versions" ("flowId", "versionNumber")
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IX_flow_versions_organizationId"
        ON "flow_versions" ("organizationId")
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IX_flow_versions_flowId"
        ON "flow_versions" ("flowId")
    `);

    // 2. Add new columns to flows (nullable until backfill completes).
    await q.query(`
      ALTER TABLE "flows"
        ADD COLUMN IF NOT EXISTS "publishedVersionId" uuid,
        ADD COLUMN IF NOT EXISTS "draftVersionId"     uuid,
        ADD COLUMN IF NOT EXISTS "isLocked"           boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS "lockedByUserId"     uuid,
        ADD COLUMN IF NOT EXISTS "lockedAt"           timestamptz
    `);

    // 3. Backfill: insert v1 for every existing flow from its current data.
    //    createdByUserId is the first membership of the org (by createdDate),
    //    falling back to any user in the system.
    await q.query(`
      INSERT INTO "flow_versions"
        ("flowVersionId", "organizationId", "flowId", "versionNumber",
         "data", "publishedAt", "createdByUserId", "createdDate", "updatedDate")
      SELECT
        gen_random_uuid(),
        f."organizationId",
        f."flowId",
        1,
        f."data",
        now(),
        COALESCE(
          (SELECT rm."userId"
             FROM "role_memberships" rm
            WHERE rm."organizationId" = f."organizationId"
            ORDER BY rm."createdDate" ASC
            LIMIT 1),
          (SELECT u."userId" FROM "users" u ORDER BY u."createdDate" ASC LIMIT 1)
        ),
        COALESCE(f."createdDate", now()),
        COALESCE(f."updatedDate", now())
      FROM "flows" f
      WHERE NOT EXISTS (
        SELECT 1 FROM "flow_versions" v
        WHERE v."flowId" = f."flowId" AND v."versionNumber" = 1
      )
    `);

    // 4. Wire publishedVersionId AND draftVersionId to point at the v1 row.
    await q.query(`
      UPDATE "flows" f
         SET "publishedVersionId" = v."flowVersionId",
             "draftVersionId"     = v."flowVersionId"
        FROM "flow_versions" v
       WHERE v."flowId" = f."flowId"
         AND v."versionNumber" = 1
    `);

    // 5. Validation gate: assert every flow now has a published pointer.
    //    If any flow is still NULL, abort before dropping the data column.
    const nullCount: Array<{ count: string }> = await q.query(`
      SELECT COUNT(*) AS count FROM "flows" WHERE "publishedVersionId" IS NULL
    `);
    const remaining = Number(nullCount[0]?.count ?? 0);
    if (remaining > 0) {
      throw new Error(
        `Migration validation failed: ${remaining} flow(s) still have NULL publishedVersionId after backfill. ` +
        `Aborting before dropping flows.data to preserve data integrity.`,
      );
    }

    // 6. Add FK constraints on the new flow columns now that all rows are set.
    await q.query(`
      ALTER TABLE "flows"
        ADD CONSTRAINT "FK_flows_publishedVersionId"
          FOREIGN KEY ("publishedVersionId")
          REFERENCES "flow_versions"("flowVersionId") ON DELETE SET NULL,
        ADD CONSTRAINT "FK_flows_draftVersionId"
          FOREIGN KEY ("draftVersionId")
          REFERENCES "flow_versions"("flowVersionId") ON DELETE SET NULL,
        ADD CONSTRAINT "FK_flows_lockedByUserId"
          FOREIGN KEY ("lockedByUserId")
          REFERENCES "users"("userId") ON DELETE SET NULL
    `);

    // 7. Drop the data column from flows (all data is now in flow_versions).
    await q.query(`ALTER TABLE "flows" DROP COLUMN IF EXISTS "data"`);
  }

  public async down(q: QueryRunner): Promise<void> {
    // Rollback note: This re-adds flows.data from the version row pointed to by
    // publishedVersionId (or the highest-numbered version if pointer is NULL).
    // After restoring data, we drop all the new version/lock infrastructure.

    // 1. Re-add flows.data column.
    await q.query(`
      ALTER TABLE "flows"
        ADD COLUMN IF NOT EXISTS "data" jsonb NOT NULL DEFAULT '{}'::jsonb
    `);

    // 2. Populate flows.data from the published or latest version.
    await q.query(`
      UPDATE "flows" f
         SET "data" = v."data"
        FROM "flow_versions" v
       WHERE v."flowVersionId" = COALESCE(
         f."publishedVersionId",
         (SELECT v2."flowVersionId"
            FROM "flow_versions" v2
           WHERE v2."flowId" = f."flowId"
           ORDER BY v2."versionNumber" DESC
           LIMIT 1)
       )
    `);

    // 3. Drop FK constraints from flows.
    await q.query(`
      ALTER TABLE "flows"
        DROP CONSTRAINT IF EXISTS "FK_flows_publishedVersionId",
        DROP CONSTRAINT IF EXISTS "FK_flows_draftVersionId",
        DROP CONSTRAINT IF EXISTS "FK_flows_lockedByUserId"
    `);

    // 4. Drop the five new columns from flows.
    await q.query(`
      ALTER TABLE "flows"
        DROP COLUMN IF EXISTS "publishedVersionId",
        DROP COLUMN IF EXISTS "draftVersionId",
        DROP COLUMN IF EXISTS "isLocked",
        DROP COLUMN IF EXISTS "lockedByUserId",
        DROP COLUMN IF EXISTS "lockedAt"
    `);

    // 5. Drop the flow_versions table (CASCADE handles any remaining FK refs).
    await q.query(`DROP TABLE IF EXISTS "flow_versions" CASCADE`);
  }
}
