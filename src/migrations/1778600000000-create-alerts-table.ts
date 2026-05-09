import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Creates `alerts` — durable per-org alert records.
 *
 * Per spec `meta/docs/superpowers/specs/2026-05-08-alert-entity-design.md`:
 *   - Columns + check constraints from §3.1 / §3.4 (ack-vs-resolve guardrails,
 *     recovery-link invariants, ack requires ackBy).
 *   - Indexes from §3.3 — the two partial indexes (WHERE ackAt IS NULL,
 *     WHERE resolvedAt IS NULL) are load-bearing for the dashboard "show me
 *     unacked CRITICAL/ERROR" query and the recovery-incident lookup.
 *   - FKs from §8: organizationId CASCADE, ackBy SET NULL, relatedAlertId
 *     SET NULL (deleting an incident must not cascade-delete its recovery).
 *
 * Spec §8 calls for CONCURRENTLY indexes; this codebase's TypeORM transaction
 * mode globally is "all" and per-migration `transaction = false` is not in
 * use here (same trade-off as the FlowRunVertexResult migration). The table
 * is empty at creation, so non-CONCURRENTLY index creation is sub-millisecond.
 */
export class CreateAlertsTable1778600000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    // --- Enum types ---
    await queryRunner.query(`
      CREATE TYPE "public"."alerts_kind_enum" AS ENUM(
        'AUTH_EXPIRED','AUTH_RECOVERED',
        'RUN_FAILED','RUN_RECOVERED',
        'RATE_LIMIT_HIGH',
        'SLO_BREACH',
        'MAINTENANCE_WINDOW','DLQ_DEPTH','SCHEMA_MISMATCH'
      )
    `);
    await queryRunner.query(`
      CREATE TYPE "public"."alerts_severity_enum" AS ENUM(
        'CRITICAL','ERROR','WARNING','INFO','SUCCESS'
      )
    `);
    await queryRunner.query(`
      CREATE TYPE "public"."alerts_source_enum" AS ENUM(
        'SYSTEM','CONNECTOR','FLOW','RUN','USER'
      )
    `);

    // --- Table ---
    await queryRunner.query(`
      CREATE TABLE "alerts" (
        "alertId" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "organizationId" uuid NOT NULL,
        "kind" "public"."alerts_kind_enum" NOT NULL,
        "severity" "public"."alerts_severity_enum" NOT NULL,
        "title" text NOT NULL,
        "body" text,
        "source" "public"."alerts_source_enum" NOT NULL,
        "sourceId" text,
        "impact" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "ackBy" uuid,
        "ackAt" TIMESTAMP WITH TIME ZONE,
        "resolvedAt" TIMESTAMP WITH TIME ZONE,
        "relatedAlertId" uuid,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "deletedDate" TIMESTAMP,
        "createdDate" TIMESTAMP NOT NULL DEFAULT now(),
        "updatedDate" TIMESTAMP NOT NULL DEFAULT now(),
        "modifiedByUserId" uuid,
        CONSTRAINT "PK_alerts" PRIMARY KEY ("alertId"),
        CONSTRAINT "CHK_alerts_resolvedAt_kinds" CHECK (
          "kind" IN ('RUN_RECOVERED','AUTH_RECOVERED')
          OR "resolvedAt" IS NULL
          OR "severity" = 'CRITICAL'
        ),
        CONSTRAINT "CHK_alerts_relatedAlertId_recovery_only" CHECK (
          "relatedAlertId" IS NULL
          OR "kind" IN ('RUN_RECOVERED','AUTH_RECOVERED')
        ),
        CONSTRAINT "CHK_alerts_ackAt_requires_ackBy" CHECK (
          "ackAt" IS NULL OR "ackBy" IS NOT NULL
        )
      )
    `);

    // --- FKs ---
    await queryRunner.query(`
      ALTER TABLE "alerts"
        ADD CONSTRAINT "FK_alerts_org" FOREIGN KEY ("organizationId") REFERENCES "organizations"("organizationId") ON UPDATE NO ACTION ON DELETE CASCADE,
        ADD CONSTRAINT "FK_alerts_ackBy" FOREIGN KEY ("ackBy") REFERENCES "users"("userId") ON UPDATE NO ACTION ON DELETE SET NULL,
        ADD CONSTRAINT "FK_alerts_relatedAlertId" FOREIGN KEY ("relatedAlertId") REFERENCES "alerts"("alertId") ON UPDATE NO ACTION ON DELETE SET NULL,
        ADD CONSTRAINT "FK_alerts_modifiedByUser" FOREIGN KEY ("modifiedByUserId") REFERENCES "users"("userId") ON UPDATE NO ACTION ON DELETE NO ACTION
    `);

    // --- Indexes (spec §3.3) ---
    // Primary "recent alerts in this org" index.
    await queryRunner.query(`CREATE INDEX "IDX_alerts_org_createdAt" ON "alerts" ("organizationId", "createdAt" DESC)`);
    // Partial: unacked rows by severity (the widget's default view).
    await queryRunner.query(`CREATE INDEX "IDX_alerts_org_severity_ackAt" ON "alerts" ("organizationId", "severity", "ackAt") WHERE "ackAt" IS NULL`);
    // Partial: unresolved rows for recovery-linking lookup.
    await queryRunner.query(`CREATE INDEX "IDX_alerts_org_kind_source_resolvedAt" ON "alerts" ("organizationId", "kind", "sourceId", "resolvedAt") WHERE "resolvedAt" IS NULL`);
    // Audit-tab future use: all alerts referencing a given source id.
    await queryRunner.query(`CREATE INDEX "IDX_alerts_sourceId" ON "alerts" ("sourceId")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_alerts_sourceId"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_alerts_org_kind_source_resolvedAt"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_alerts_org_severity_ackAt"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_alerts_org_createdAt"`);
    await queryRunner.query(`DROP TABLE "alerts"`);
    await queryRunner.query(`DROP TYPE "public"."alerts_source_enum"`);
    await queryRunner.query(`DROP TYPE "public"."alerts_severity_enum"`);
    await queryRunner.query(`DROP TYPE "public"."alerts_kind_enum"`);
  }
}
