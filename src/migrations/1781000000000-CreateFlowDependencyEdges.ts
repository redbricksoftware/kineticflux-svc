import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Create the derived dependency-graph edge table.
 *
 * - Indexed for both inbound (target-keyed) and outbound (source-keyed) lookups.
 * - Unique on (org, source, target, edgeKind, sourceVertexId) so two vertices in
 *   the same flow that reference the same connector instance produce two rows.
 * - sourceVertexId is denormalized from the sourceLocation jsonb so the unique
 *   constraint can include it (Postgres unique indexes cannot span jsonb keys).
 * - No backfill: an idle reconciler pass (or the first event) materializes edges.
 */
export class CreateFlowDependencyEdges1781000000000 implements MigrationInterface {
  name = 'CreateFlowDependencyEdges1781000000000';

  public async up(qr: QueryRunner): Promise<void> {
    await qr.query(`
      CREATE TYPE "public"."flow_dependency_edges_sourcetype_enum" AS ENUM('FLOW', 'CONNECTOR_INSTANCE', 'SECRET_REF')
    `);
    await qr.query(`
      CREATE TYPE "public"."flow_dependency_edges_targettype_enum" AS ENUM('FLOW', 'CONNECTOR_INSTANCE', 'SECRET_REF')
    `);
    await qr.query(`
      CREATE TYPE "public"."flow_dependency_edges_edgekind_enum" AS ENUM('FLOW_USES_CONNECTOR_INSTANCE', 'FLOW_USES_SECRET_REF')
    `);

    await qr.query(`
      CREATE TABLE "flow_dependency_edges" (
        "flowDependencyEdgeId" uuid NOT NULL DEFAULT uuidv7(),
        "organizationId" uuid NOT NULL,
        "sourceType" "public"."flow_dependency_edges_sourcetype_enum" NOT NULL,
        "sourceId" uuid NOT NULL,
        "sourceFlowVersionId" uuid NOT NULL,
        "targetType" "public"."flow_dependency_edges_targettype_enum" NOT NULL,
        "targetId" uuid NOT NULL,
        "edgeKind" "public"."flow_dependency_edges_edgekind_enum" NOT NULL,
        "sourceVertexId" uuid,
        "sourceLocation" jsonb NOT NULL,
        "computedAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "PK_flow_dependency_edges" PRIMARY KEY ("flowDependencyEdgeId"),
        CONSTRAINT "FK_flow_dependency_edges_org" FOREIGN KEY ("organizationId") REFERENCES "organizations" ("organizationId") ON DELETE CASCADE
      )
    `);

    await qr.query(`CREATE INDEX "IX_flow_dependency_edges_org_target" ON "flow_dependency_edges" ("organizationId", "targetType", "targetId")`);
    await qr.query(`CREATE INDEX "IX_flow_dependency_edges_org_source" ON "flow_dependency_edges" ("organizationId", "sourceType", "sourceId")`);
    await qr.query(`CREATE INDEX "IX_flow_dependency_edges_sourceId" ON "flow_dependency_edges" ("sourceId")`);
    // Partial unique: sourceVertexId may be NULL for non-vertex-scoped edges
    // (e.g. FLOW_USES_SECRET_REF from a flow-secret binding). Two rows that both
    // hold NULL would otherwise collide; the partial index lets nulls coexist.
    await qr.query(`
      CREATE UNIQUE INDEX "UQ_flow_dependency_edges_identity_vertex"
      ON "flow_dependency_edges" ("organizationId", "sourceId", "targetId", "edgeKind", "sourceVertexId")
      WHERE "sourceVertexId" IS NOT NULL
    `);
    await qr.query(`
      CREATE UNIQUE INDEX "UQ_flow_dependency_edges_identity_no_vertex"
      ON "flow_dependency_edges" ("organizationId", "sourceId", "targetId", "edgeKind")
      WHERE "sourceVertexId" IS NULL
    `);
  }

  public async down(qr: QueryRunner): Promise<void> {
    await qr.query(`DROP TABLE IF EXISTS "flow_dependency_edges"`);
    await qr.query(`DROP TYPE IF EXISTS "public"."flow_dependency_edges_edgekind_enum"`);
    await qr.query(`DROP TYPE IF EXISTS "public"."flow_dependency_edges_targettype_enum"`);
    await qr.query(`DROP TYPE IF EXISTS "public"."flow_dependency_edges_sourcetype_enum"`);
  }
}
