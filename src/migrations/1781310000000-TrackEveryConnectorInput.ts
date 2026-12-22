import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * svc-049-01: a step may use more than one connector instance, and svc used to record
 * only the one of the input named `connectorInstanceId`. An instance used through any
 * other input could be deleted under a live flow.
 *
 * Allows a row per instance and adds the missing rows of the versions that exist: a
 * value of the step that is the id of a connector instance of the same organization.
 * That includes one left behind by a former choice of provider; the next save of the
 * flow drops it. An older svc running beside keeps working: it writes one row per
 * vertex, which the new index allows too.
 */
export class TrackEveryConnectorInput1781310000000 implements MigrationInterface {
  name = 'TrackEveryConnectorInput1781310000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_connector_instance_usages_version_vertex_instance" ON "connector_instance_usages" ("flowVersionId", "vertexId", "connectorInstanceId")`);
    await queryRunner.query(`DROP INDEX "UQ_connector_instance_usages_version_vertex"`);
    await queryRunner.query(`
      INSERT INTO "connector_instance_usages" ("organizationId", "connectorInstanceId", "flowId", "flowVersionId", "vertexId", "vertexName")
      SELECT v."organizationId", i."connectorInstanceId", v."flowId", v."flowVersionId", n->>'id', COALESCE(NULLIF(TRIM(n->'data'->>'label'), ''), n->>'id')
        FROM "flow_versions" v
        CROSS JOIN LATERAL jsonb_array_elements(CASE jsonb_typeof(v.data->'nodes') WHEN 'array' THEN v.data->'nodes' ELSE '[]' END) n
        CROSS JOIN LATERAL jsonb_each_text(CASE jsonb_typeof(n->'data') WHEN 'object' THEN n->'data' ELSE '{}' END) d
        JOIN "connector_instances" i ON i."organizationId" = v."organizationId" AND i."connectorInstanceId"::text = LOWER(d.value)
       WHERE n->>'id' <> ''
      ON CONFLICT DO NOTHING`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // The narrow index holds one row per vertex. The older svc reads no more than that.
    await queryRunner.query(`
      DELETE FROM "connector_instance_usages" a USING "connector_instance_usages" b
       WHERE a."flowVersionId" = b."flowVersionId" AND a."vertexId" = b."vertexId" AND a."connectorInstanceUsageId" > b."connectorInstanceUsageId"`);
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_connector_instance_usages_version_vertex" ON "connector_instance_usages" ("flowVersionId", "vertexId")`);
    await queryRunner.query(`DROP INDEX "UQ_connector_instance_usages_version_vertex_instance"`);
  }
}
