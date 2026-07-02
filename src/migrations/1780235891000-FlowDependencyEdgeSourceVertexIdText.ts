import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * DTO-BUG-001: flow_dependency_edges.sourceVertexId was `uuid`, but vertex ids
 * across the package are author-assigned strings from the flow DAG, NOT
 * UUIDs (see Trigger.vertexId / FlowRunVertexResult.vertexId, both `text`).
 * dependencyGraph.service.ts writes the raw graph node.id into this column;
 * any non-UUID vertex id (API/template/agent-authored, e.g. 'node-webhook-1')
 * throws Postgres "invalid input syntax for type uuid" during dependency-
 * graph reconcile. Widen to `text` to match shared-dto's FlowDependencyEdge
 * entity (kineticflux-shared-dto@0.0.161, DTO-BUG-001).
 *
 * The two partial unique indexes on this column
 * (UQ_flow_dependency_edges_identity_vertex / ..._no_vertex) are not dropped
 * and recreated — Postgres automatically reparses index predicates/expressions
 * against the new column type during ALTER COLUMN TYPE.
 */
export class FlowDependencyEdgeSourceVertexIdText1780235891000 implements MigrationInterface {
  name = 'FlowDependencyEdgeSourceVertexIdText1780235891000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "flow_dependency_edges"
        ALTER COLUMN "sourceVertexId" TYPE text USING "sourceVertexId"::text
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Reverts to uuid; will fail if any row's sourceVertexId is not a valid
    // UUID string (expected post-forward-migration for non-UUID vertex ids —
    // pre-launch DBs are resettable, so this is not hardened further).
    await queryRunner.query(`
      ALTER TABLE "flow_dependency_edges"
        ALTER COLUMN "sourceVertexId" TYPE uuid USING "sourceVertexId"::uuid
    `);
  }
}
