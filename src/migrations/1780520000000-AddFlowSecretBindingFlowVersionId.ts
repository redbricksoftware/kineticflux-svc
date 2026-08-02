import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * DTO-ARCH-002 / W9.3 — version-scope `flow_secret_bindings`.
 *
 * WHY: `nodeId` is only meaningful inside ONE version's graph (FlowVersion.data),
 * but the table's identity was `UQ_flow_secret_bindings_flow_node_field
 * (flowId, nodeId, fieldPath)` — a single per-flow namespace shared by the
 * published and the draft graph. `FlowService.rebuildBindings` therefore deleted
 * EVERY row of the flow and re-inserted from whichever graph it was handed (the
 * DRAFT, on the `update()` path), so a draft-only edit that removed a secret
 * input destroyed the binding row the still-PUBLISHED version relied on.
 *
 * That row is also the delete-protection: `secretRefId` FKs `secret_refs`
 * ON DELETE RESTRICT and `SecretRefService.softDelete` hard-deletes (Vault path
 * included) only when `bindingCount === 0`. So the clobber silently un-protected
 * a secret a running published flow still used — the schema root of the HIGH
 * SVC-BUG-289 (whose runtime half, the published-only dependency-edge extractor,
 * already landed).
 *
 * WHAT: `flowVersionId` (uuid NOT NULL, FK → flow_versions ON DELETE CASCADE) +
 * the identity becomes `(flowId, flowVersionId, nodeId, fieldPath)`. The svc
 * commit landing alongside this migration rewrites `rebuildBindings` to keep the
 * published AND the draft version's rows simultaneously and to GC rows for any
 * version that is neither.
 *
 * ORDERING (nullable → backfill → constraint, one forward migration): the column
 * cannot be added NOT NULL to a non-empty table, and the new unique key cannot be
 * created while rows are unstamped. Default (transactional) migration, so a
 * failure anywhere leaves the table exactly as it was.
 *
 * NO DEDUP STEP IS NEEDED before the new unique key — asserted, not assumed: the
 * OLD key `(flowId, nodeId, fieldPath)` is STRICTLY STRONGER than the new
 * `(flowId, flowVersionId, nodeId, fieldPath)` (same columns plus one). Every
 * surviving row already satisfies the old key, and adding a column to a unique
 * key can only split groups, never merge them. (`down()` DOES need a dedup —
 * see there.)
 *
 * BACKFILL PROVENANCE: existing rows were written by `rebuildBindings` from the
 * graph of the last save, which on the `update()` path is the DRAFT
 * (`create()`/`revert()` leave draft == published), so the honest stamp is
 * `COALESCE(flows."draftVersionId", flows."publishedVersionId")`.
 *
 * KNOWN, ACCEPTED GAP: this can only stamp ONE version per row, so a flow
 * published at V1 and drafted forward to V5 keeps V5 rows only and its PUBLISHED
 * version has none. SQL cannot re-derive them — deciding which node fields are
 * SECRET inputs requires runner's component manifests. The svc commit landing
 * with this migration therefore self-heals: `rebuildBindings` detects a retained
 * version with zero rows and derives that version's bindings from its stored
 * graph on the flow's next save. Pre-launch (no production data) this window is
 * a non-issue; the code path is the durable fix.
 */
export class AddFlowSecretBindingFlowVersionId1780520000000 implements MigrationInterface {
  name = 'AddFlowSecretBindingFlowVersionId1780520000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // 1. Nullable column first — a non-empty table rejects a NOT NULL add.
    await queryRunner.query(`
      ALTER TABLE "flow_secret_bindings"
        ADD COLUMN IF NOT EXISTS "flowVersionId" uuid
    `);

    // 2. Backfill from the owning flow's DRAFT pointer (the graph rebuildBindings
    //    actually wrote these rows from), falling back to PUBLISHED.
    await queryRunner.query(`
      UPDATE "flow_secret_bindings" b
      SET "flowVersionId" = COALESCE(f."draftVersionId", f."publishedVersionId")
      FROM "flows" f
      WHERE f."flowId" = b."flowId"
        AND b."flowVersionId" IS NULL
        AND COALESCE(f."draftVersionId", f."publishedVersionId") IS NOT NULL
    `);

    // 3. Any row still unstamped belongs to a flow with NEITHER pointer set —
    //    i.e. a flow with no version at all, so no graph can reference it. Such a
    //    row is dangling by definition (FlowService.insertFlowWithV1 always sets
    //    draftVersionId, so this is only reachable for manually-inserted/legacy
    //    rows), and NOT NULL must hold. Delete rather than invent a version id.
    //    Anything real is re-derived by rebuildBindings on the flow's next save.
    const orphaned = (await queryRunner.query(`
      SELECT COUNT(*)::text AS count FROM "flow_secret_bindings" WHERE "flowVersionId" IS NULL
    `)) as Array<{ count: string }>;
    if (orphaned[0] && orphaned[0].count !== '0') {
      // eslint-disable-next-line no-console
      console.warn(`[${this.name}] deleting ${orphaned[0].count} flow_secret_bindings row(s) whose flow has no draft/published version`);
    }
    await queryRunner.query(`DELETE FROM "flow_secret_bindings" WHERE "flowVersionId" IS NULL`);

    // 4. Now the column can carry the invariant.
    await queryRunner.query(`
      ALTER TABLE "flow_secret_bindings"
        ALTER COLUMN "flowVersionId" SET NOT NULL
    `);

    // 5. FK. CASCADE mirrors FK_connector_instance_usages_flowVersion: a version
    //    row that goes away takes its derived bindings with it. (flows already
    //    cascades to BOTH tables independently, so this only bites if version
    //    pruning is ever introduced — svc has no FlowVersion delete today.)
    await queryRunner.query(`
      ALTER TABLE "flow_secret_bindings"
        ADD CONSTRAINT "FK_flow_secret_bindings_flowVersion"
        FOREIGN KEY ("flowVersionId") REFERENCES "flow_versions"("flowVersionId") ON DELETE CASCADE
    `);

    // 6. Swap the identity: drop the version-blind key, add the version-scoped one.
    await queryRunner.query(`
      ALTER TABLE "flow_secret_bindings"
        DROP CONSTRAINT IF EXISTS "UQ_flow_secret_bindings_flow_node_field"
    `);
    await queryRunner.query(`
      ALTER TABLE "flow_secret_bindings"
        ADD CONSTRAINT "UQ_flow_secret_bindings_flow_version_node_field"
        UNIQUE ("flowId", "flowVersionId", "nodeId", "fieldPath")
    `);

    // 7. The new unique key is flowId-PREFIXED, so it gives "flowVersionId" no
    //    usable btree, and Postgres does NOT auto-index a referencing column:
    //    without this index every flow_versions delete (and every flows →
    //    flow_versions cascade) seq-scans flow_secret_bindings. Also serves
    //    rebuildBindings' per-version reads. Mirrors the entity decorator
    //    @Index('IX_flow_secret_bindings_flowVersion', ['flowVersionId']).
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IX_flow_secret_bindings_flowVersion"
        ON "flow_secret_bindings" ("flowVersionId")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Restoring the OLD (flowId, nodeId, fieldPath) key requires collapsing the
    // rows this feature deliberately keeps side by side: with both the published
    // and the draft version bound, one (flow, node, field) can legitimately have
    // TWO rows. Keep the draft-version row (that is what the pre-migration table
    // held — rebuildBindings wrote from the draft graph), then the
    // published-version row, then anything else; tie-break on the uuidv7 PK,
    // which is time-ordered. This is lossy by nature — down() cannot reconstruct
    // a schema that cannot represent the data.
    await queryRunner.query(`
      DELETE FROM "flow_secret_bindings" b
      USING (
        SELECT b2."flowSecretBindingId",
               ROW_NUMBER() OVER (
                 PARTITION BY b2."flowId", b2."nodeId", b2."fieldPath"
                 ORDER BY (
                   CASE
                     WHEN b2."flowVersionId" = f."draftVersionId" THEN 0
                     WHEN b2."flowVersionId" = f."publishedVersionId" THEN 1
                     ELSE 2
                   END
                 ), b2."flowSecretBindingId" DESC
               ) AS rn
        FROM "flow_secret_bindings" b2
        JOIN "flows" f ON f."flowId" = b2."flowId"
      ) ranked
      WHERE b."flowSecretBindingId" = ranked."flowSecretBindingId" AND ranked.rn > 1
    `);

    await queryRunner.query(`DROP INDEX IF EXISTS "IX_flow_secret_bindings_flowVersion"`);
    await queryRunner.query(`
      ALTER TABLE "flow_secret_bindings"
        DROP CONSTRAINT IF EXISTS "UQ_flow_secret_bindings_flow_version_node_field"
    `);
    await queryRunner.query(`
      ALTER TABLE "flow_secret_bindings"
        DROP CONSTRAINT IF EXISTS "FK_flow_secret_bindings_flowVersion"
    `);
    await queryRunner.query(`
      ALTER TABLE "flow_secret_bindings"
        DROP COLUMN IF EXISTS "flowVersionId"
    `);
    await queryRunner.query(`
      ALTER TABLE "flow_secret_bindings"
        ADD CONSTRAINT "UQ_flow_secret_bindings_flow_node_field"
        UNIQUE ("flowId", "nodeId", "fieldPath")
    `);
  }
}
