import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `flow_todo_items` — flow-scoped shared checklist of todos & ideas.
 * Mirrors `@kineticflux/shared-dto`'s `FlowTodoItem` entity exactly.
 * Spec: meta/docs/superpowers/specs/2026-07-16-flow-todos-and-ideas-design.md
 */
export class CreateFlowTodoItems1780290000000 implements MigrationInterface {
  name = 'CreateFlowTodoItems1780290000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'flow_todo_kind_enum') THEN
      CREATE TYPE "public"."flow_todo_kind_enum" AS ENUM ('TODO','IDEA'); END IF; END $$;`);
    await q.query(`CREATE TABLE IF NOT EXISTS "flow_todo_items" (
      "flowTodoItemId" uuid PRIMARY KEY DEFAULT uuidv7(),
      "organizationId" uuid NOT NULL REFERENCES "organizations"("organizationId") ON DELETE CASCADE,
      "flowId" uuid NOT NULL REFERENCES "flows"("flowId") ON DELETE CASCADE,
      "text" character varying(500) NOT NULL,
      "kind" "public"."flow_todo_kind_enum" NOT NULL,
      "sortOrder" double precision NOT NULL,
      "completedAt" timestamptz,
      "completedByUserId" uuid REFERENCES "users"("userId") ON DELETE SET NULL,
      "createdByUserId" uuid NOT NULL REFERENCES "users"("userId") ON DELETE RESTRICT,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await q.query(`CREATE INDEX IF NOT EXISTS "ix_flow_todo_items_org" ON "flow_todo_items" ("organizationId")`);
    await q.query(`CREATE INDEX IF NOT EXISTS "ix_flow_todo_items_flow" ON "flow_todo_items" ("flowId")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "flow_todo_items"`);
    await q.query(`DROP TYPE IF EXISTS "public"."flow_todo_kind_enum"`);
  }
}
