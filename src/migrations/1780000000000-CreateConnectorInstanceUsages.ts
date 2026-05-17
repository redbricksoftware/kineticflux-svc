import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Denormalize connector instance ↔ flow vertex usage into a dedicated junction
 * table. Promotes spec §3.2 from option (a) JIT JSONB scan to option (b).
 *
 * Junction rows are immutable per flow_version; on every new flow_version we
 * insert new rows. The listUsage query JOINs on Flow.publishedVersionId /
 * Flow.draftVersionId so stale rows for orphan versions are filtered out
 * naturally.
 *
 * Backfill walks every existing flow_version's data.nodes array.
 */
export class CreateConnectorInstanceUsages1780000000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "connector_instance_usages" (
        "connectorInstanceUsageId" uuid PRIMARY KEY DEFAULT uuidv7(),
        "organizationId" uuid NOT NULL,
        "connectorInstanceId" uuid NOT NULL,
        "flowId" uuid NOT NULL,
        "flowVersionId" uuid NOT NULL,
        "vertexId" text NOT NULL,
        "vertexName" text NOT NULL,
        "createdDate" timestamp DEFAULT now() NOT NULL,
        "updatedDate" timestamp DEFAULT now() NOT NULL,
        "deletedDate" timestamp,
        "modifiedByUserId" uuid,
        CONSTRAINT "FK_connector_instance_usages_org" FOREIGN KEY ("organizationId") REFERENCES "organizations" ("organizationId") ON DELETE NO ACTION,
        CONSTRAINT "FK_connector_instance_usages_instance" FOREIGN KEY ("connectorInstanceId") REFERENCES "connector_instances" ("connectorInstanceId") ON DELETE RESTRICT,
        CONSTRAINT "FK_connector_instance_usages_flow" FOREIGN KEY ("flowId") REFERENCES "flows" ("flowId") ON DELETE CASCADE,
        CONSTRAINT "FK_connector_instance_usages_flowVersion" FOREIGN KEY ("flowVersionId") REFERENCES "flow_versions" ("flowVersionId") ON DELETE CASCADE,
        CONSTRAINT "FK_connector_instance_usages_modifiedBy" FOREIGN KEY ("modifiedByUserId") REFERENCES "users" ("userId") ON DELETE NO ACTION
      )
    `);

    await queryRunner.query(`CREATE INDEX "IX_connector_instance_usages_org_instance" ON "connector_instance_usages" ("organizationId", "connectorInstanceId")`);
    await queryRunner.query(`CREATE INDEX "IX_connector_instance_usages_flowVersion" ON "connector_instance_usages" ("flowVersionId")`);
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_connector_instance_usages_version_vertex" ON "connector_instance_usages" ("flowVersionId", "vertexId")`);

    // Backfill: walk every flow_version's nodes array, materialize a row per
    // vertex that carries data.connectorInstanceId. Uses flows.organizationId
    // (denormalized into the junction) and falls back from data.label to
    // node.id for vertexName.
    //
    // NOT IN guards against re-running this backfill if the migration is
    // re-applied after partial state — the unique (flowVersionId, vertexId)
    // index would also catch dupes, but skipping the insert is cleaner.
    await queryRunner.query(`
      INSERT INTO "connector_instance_usages" (
        "organizationId",
        "connectorInstanceId",
        "flowId",
        "flowVersionId",
        "vertexId",
        "vertexName"
      )
      SELECT
        f."organizationId",
        (node->'data'->>'connectorInstanceId')::uuid,
        fv."flowId",
        fv."flowVersionId",
        node->>'id',
        COALESCE(NULLIF(node->'data'->>'label', ''), node->>'id', 'Unknown vertex')
      FROM "flow_versions" fv
      JOIN "flows" f ON f."flowId" = fv."flowId"
      CROSS JOIN LATERAL jsonb_array_elements(fv."data"->'nodes') AS node
      WHERE node->'data'->>'connectorInstanceId' IS NOT NULL
        AND node->'data'->>'connectorInstanceId' ~ '^[0-9a-fA-F-]{36}$'
        AND NOT EXISTS (
          SELECT 1 FROM "connector_instance_usages" u
          WHERE u."flowVersionId" = fv."flowVersionId" AND u."vertexId" = node->>'id'
        )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "connector_instance_usages"`);
  }
}
