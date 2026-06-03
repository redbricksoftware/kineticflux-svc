import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * DB optimization wave (2026-06-02) — derived from the shared-dto database review
 * (todo_and_plans/2026-06-02-shared-dto-db-optimization-eval.md), reconciled
 * against the *actual* deployed schema.
 *
 * Only changes that are safe and valuable on the real schema are applied here.
 * Findings that the real schema already handles, forbids, or that are entangled
 * with app behaviour were deliberately excluded (see the eval doc's "Reconciled"
 * section): H1 (already covered by ix_flow_runs_org_flow_enqueued), H4 / the
 * StandardFields consolidation (createdAt is the RANGE partition key of
 * flow_run_vertex_results / flow_runs / run_artifacts — undroppable), M1 (the
 * partitioning already bounds queue-table bloat), H3 citext + H5 select:false +
 * N3/N4 (entangled with trgm search / execution paths / soft-delete semantics —
 * each needs its own audited change), P3 (partitioning already shipped).
 *
 * Includes: H2 (OAuth unique-partial indexes), M2 (FK-column indexes),
 * M3 (shared PG enum types), M5 (drop redundant indexes), M6 (partial list
 * indexes), N1 (inet IP columns), N2 (camelCase health-transition columns).
 */
export class DbOptimizationWave1780235867000 implements MigrationInterface {
  name = 'DbOptimizationWave1780235867000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // ── H2: OAuth subject ids → UNIQUE PARTIAL (were non-unique full indexes).
    // Unique prevents two accounts linking the same external identity; partial
    // skips the many NULL rows.
    await queryRunner.query(`DROP INDEX "public"."IDX_users_googleUserId"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_users_appleUserId"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_users_facebookUserId"`);
    await queryRunner.query(`CREATE UNIQUE INDEX "ix_users_google_user_id" ON "users" ("googleUserId") WHERE "googleUserId" IS NOT NULL`);
    await queryRunner.query(`CREATE UNIQUE INDEX "ix_users_apple_user_id" ON "users" ("appleUserId") WHERE "appleUserId" IS NOT NULL`);
    await queryRunner.query(`CREATE UNIQUE INDEX "ix_users_facebook_user_id" ON "users" ("facebookUserId") WHERE "facebookUserId" IS NOT NULL`);

    // ── M2: index FK columns that are referential-action targets (Postgres does
    // not auto-index FK columns; the referential-action check seq-scans without).
    await queryRunner.query(`CREATE INDEX "idx_refresh_token_sessions_expires_at" ON "refresh_token_sessions" ("expiresAt")`);
    await queryRunner.query(`CREATE INDEX "IDX_connector_instances_secretRefId" ON "connector_instances" ("secretRefId")`);
    await queryRunner.query(`CREATE INDEX "IDX_connector_instance_usages_connectorInstanceId" ON "connector_instance_usages" ("connectorInstanceId")`);
    await queryRunner.query(`CREATE INDEX "IDX_connector_instance_usages_flowId" ON "connector_instance_usages" ("flowId")`);
    await queryRunner.query(`CREATE INDEX "IDX_triggers_signingSecretRefId" ON "triggers" ("signingSecretRefId")`);
    await queryRunner.query(`CREATE INDEX "IDX_triggers_pollingSecretRefId" ON "triggers" ("pollingSecretRefId")`);
    await queryRunner.query(`CREATE INDEX "IDX_runners_active_heartbeat" ON "runners" ("active", "lastHeartbeatAt")`);

    // ── M3: one PG enum type per TS enum. organizations.runsPriorityTier joins
    // the existing run_priority_tier_enum (shared with flow_runs.priorityTier);
    // assistMode moves onto a shared assist_mode_enum. Drops the per-table types.
    await queryRunner.query(`ALTER TABLE "organizations" ALTER COLUMN "runsPriorityTier" DROP DEFAULT`);
    await queryRunner.query(`ALTER TABLE "organizations" ALTER COLUMN "runsPriorityTier" TYPE "public"."run_priority_tier_enum" USING "runsPriorityTier"::"text"::"public"."run_priority_tier_enum"`);
    await queryRunner.query(`ALTER TABLE "organizations" ALTER COLUMN "runsPriorityTier" SET DEFAULT 'DEFAULT'`);
    await queryRunner.query(`DROP TYPE "public"."organizations_runsprioritytier_enum"`);

    await queryRunner.query(`CREATE TYPE "public"."assist_mode_enum" AS ENUM('DISABLED', 'ORG_KEY', 'PLATFORM_KEY')`);
    await queryRunner.query(`ALTER TABLE "organizations" ALTER COLUMN "assistMode" DROP DEFAULT`);
    await queryRunner.query(`ALTER TABLE "organizations" ALTER COLUMN "assistMode" TYPE "public"."assist_mode_enum" USING "assistMode"::"text"::"public"."assist_mode_enum"`);
    await queryRunner.query(`ALTER TABLE "organizations" ALTER COLUMN "assistMode" SET DEFAULT 'PLATFORM_KEY'`);
    await queryRunner.query(`DROP TYPE "public"."organizations_assistmode_enum"`);

    // ── M5: drop redundant indexes (each covered by a composite/unique leftmost prefix).
    await queryRunner.query(`DROP INDEX "public"."IX_connector_instance_usages_flowVersion"`); // covered by UQ(flowVersionId, vertexId)
    await queryRunner.query(`DROP INDEX "public"."IDX_run_artifact_organizationId"`);          // covered by (org, createdAt) and (org, flowRunId)
    await queryRunner.query(`DROP INDEX "public"."IDX_1f6bae8ed5c9ca9a6056a901f2"`);           // organization_vaults: covered by UQ_organization_vaults_org
    await queryRunner.query(`DROP INDEX "public"."IDX_d2d82230c93da52e496862ead6"`);           // org_vault_recovery_shares: covered by (org, shareIndex)
    await queryRunner.query(`DROP INDEX "public"."IDX_eb3371cf94efe49703fc433696"`);           // flow_secret_bindings flowId: covered by UQ(flowId, nodeId, fieldPath)
    await queryRunner.query(`DROP INDEX "public"."IDX_9d1b45e10ec457910a09fe9222"`);           // flow_secret_bindings secretRefId: covered by (secretRefId, flowId)
    await queryRunner.query(`DROP INDEX "public"."IDX_b4dde3b2486650dce00bf12f33"`);           // flow_versions flowId: covered by UQ(flowId, versionNumber)

    // ── M6: partial indexes for the dominant query shapes.
    // Ephemeral cleanup: lead-with-boolean wastes the index; partial indexes only
    // the handful of ephemeral test-run flows the cleanup job scans.
    await queryRunner.query(`DROP INDEX "public"."idx_flow_ephemeral_created"`);
    await queryRunner.query(`CREATE INDEX "idx_flow_ephemeral_created" ON "flows" ("createdDate") WHERE "isEphemeralTestRun"`);
    // Main org-scoped flow list: WHERE org AND deletedAt IS NULL ORDER BY createdDate DESC.
    await queryRunner.query(`CREATE INDEX "idx_flows_org_created_active" ON "flows" ("organizationId", "createdDate") WHERE "deletedAt" IS NULL`);
    // "Open alerts for org" dashboard.
    await queryRunner.query(`CREATE INDEX "idx_alerts_org_unresolved" ON "alerts" ("organizationId", "createdAt") WHERE "resolvedAt" IS NULL`);

    // ── N1: inet for IP columns (compact + validated; matches secret_access_logs.ipAddress).
    await queryRunner.query(`ALTER TABLE "webhook_deliveries" ALTER COLUMN "sourceIp" TYPE inet USING "sourceIp"::inet`);
    await queryRunner.query(`ALTER TABLE "agents" ALTER COLUMN "lastConnectedFromIp" TYPE inet USING "lastConnectedFromIp"::inet`);
    await queryRunner.query(`ALTER TABLE "agents" ALTER COLUMN "egressIpAllowlist" TYPE inet[] USING "egressIpAllowlist"::inet[]`);

    // ── M6 (webhook): org + time composite for deliverability dashboards;
    // replaces the standalone (organizationId) index.
    await queryRunner.query(`DROP INDEX "public"."IDX_a6dfaef0dc9687415d6b4648bd"`); // webhook_deliveries standalone (organizationId)
    await queryRunner.query(`CREATE INDEX "IX_webhook_deliveries_org_received" ON "webhook_deliveries" ("organizationId", "receivedAt")`);

    // ── N2: platform_health_transitions snake_case → camelCase (the lone outlier).
    // RENAME COLUMN keeps the data and auto-updates the dependent indexes; the
    // CHECK constraints are dropped first (they reference the old names) and
    // re-added against the camelCase identifiers.
    await queryRunner.query(`ALTER TABLE "platform_health_transitions" DROP CONSTRAINT "platform_health_transition_from_status_check"`);
    await queryRunner.query(`ALTER TABLE "platform_health_transitions" DROP CONSTRAINT "platform_health_transition_to_status_check"`);
    await queryRunner.query(`ALTER TABLE "platform_health_transitions" RENAME COLUMN "entity_id" TO "entityId"`);
    await queryRunner.query(`ALTER TABLE "platform_health_transitions" RENAME COLUMN "from_status" TO "fromStatus"`);
    await queryRunner.query(`ALTER TABLE "platform_health_transitions" RENAME COLUMN "to_status" TO "toStatus"`);
    await queryRunner.query(`ALTER TABLE "platform_health_transitions" RENAME COLUMN "at_ts" TO "atTs"`);
    await queryRunner.query(`ALTER TABLE "platform_health_transitions" RENAME COLUMN "error_summary" TO "errorSummary"`);
    await queryRunner.query(`ALTER TABLE "platform_health_transitions" RENAME COLUMN "created_at" TO "createdAt"`);
    await queryRunner.query(`ALTER TABLE "platform_health_transitions" ADD CONSTRAINT "CHK_health_transition_from_status" CHECK ("fromStatus" IN ('up','down','unknown'))`);
    await queryRunner.query(`ALTER TABLE "platform_health_transitions" ADD CONSTRAINT "CHK_health_transition_to_status" CHECK ("toStatus" IN ('up','down'))`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // ── N2 (reverse)
    await queryRunner.query(`ALTER TABLE "platform_health_transitions" DROP CONSTRAINT "CHK_health_transition_to_status"`);
    await queryRunner.query(`ALTER TABLE "platform_health_transitions" DROP CONSTRAINT "CHK_health_transition_from_status"`);
    await queryRunner.query(`ALTER TABLE "platform_health_transitions" RENAME COLUMN "createdAt" TO "created_at"`);
    await queryRunner.query(`ALTER TABLE "platform_health_transitions" RENAME COLUMN "errorSummary" TO "error_summary"`);
    await queryRunner.query(`ALTER TABLE "platform_health_transitions" RENAME COLUMN "atTs" TO "at_ts"`);
    await queryRunner.query(`ALTER TABLE "platform_health_transitions" RENAME COLUMN "toStatus" TO "to_status"`);
    await queryRunner.query(`ALTER TABLE "platform_health_transitions" RENAME COLUMN "fromStatus" TO "from_status"`);
    await queryRunner.query(`ALTER TABLE "platform_health_transitions" RENAME COLUMN "entityId" TO "entity_id"`);
    await queryRunner.query(`ALTER TABLE "platform_health_transitions" ADD CONSTRAINT "platform_health_transition_to_status_check" CHECK ((to_status)::text = ANY (ARRAY['up'::text, 'down'::text]))`);
    await queryRunner.query(`ALTER TABLE "platform_health_transitions" ADD CONSTRAINT "platform_health_transition_from_status_check" CHECK ((from_status)::text = ANY (ARRAY['up'::text, 'down'::text, 'unknown'::text]))`);

    // ── M6 (webhook, reverse)
    await queryRunner.query(`DROP INDEX "public"."IX_webhook_deliveries_org_received"`);
    await queryRunner.query(`CREATE INDEX "IDX_a6dfaef0dc9687415d6b4648bd" ON "webhook_deliveries" ("organizationId")`);

    // ── N1 (reverse)
    await queryRunner.query(`ALTER TABLE "agents" ALTER COLUMN "egressIpAllowlist" TYPE text[] USING "egressIpAllowlist"::text[]`);
    await queryRunner.query(`ALTER TABLE "agents" ALTER COLUMN "lastConnectedFromIp" TYPE text USING "lastConnectedFromIp"::text`);
    await queryRunner.query(`ALTER TABLE "webhook_deliveries" ALTER COLUMN "sourceIp" TYPE text USING "sourceIp"::text`);

    // ── M6 (reverse)
    await queryRunner.query(`DROP INDEX "public"."idx_alerts_org_unresolved"`);
    await queryRunner.query(`DROP INDEX "public"."idx_flows_org_created_active"`);
    await queryRunner.query(`DROP INDEX "public"."idx_flow_ephemeral_created"`);
    await queryRunner.query(`CREATE INDEX "idx_flow_ephemeral_created" ON "flows" ("isEphemeralTestRun", "createdDate")`);

    // ── M5 (reverse)
    await queryRunner.query(`CREATE INDEX "IDX_b4dde3b2486650dce00bf12f33" ON "flow_versions" ("flowId")`);
    await queryRunner.query(`CREATE INDEX "IDX_9d1b45e10ec457910a09fe9222" ON "flow_secret_bindings" ("secretRefId")`);
    await queryRunner.query(`CREATE INDEX "IDX_eb3371cf94efe49703fc433696" ON "flow_secret_bindings" ("flowId")`);
    await queryRunner.query(`CREATE INDEX "IDX_d2d82230c93da52e496862ead6" ON "org_vault_recovery_shares" ("organizationId")`);
    await queryRunner.query(`CREATE INDEX "IDX_1f6bae8ed5c9ca9a6056a901f2" ON "organization_vaults" ("organizationId")`);
    await queryRunner.query(`CREATE INDEX "IDX_run_artifact_organizationId" ON "run_artifacts" ("organizationId")`);
    await queryRunner.query(`CREATE INDEX "IX_connector_instance_usages_flowVersion" ON "connector_instance_usages" ("flowVersionId")`);

    // ── M3 (reverse)
    await queryRunner.query(`CREATE TYPE "public"."organizations_assistmode_enum" AS ENUM('DISABLED', 'ORG_KEY', 'PLATFORM_KEY')`);
    await queryRunner.query(`ALTER TABLE "organizations" ALTER COLUMN "assistMode" DROP DEFAULT`);
    await queryRunner.query(`ALTER TABLE "organizations" ALTER COLUMN "assistMode" TYPE "public"."organizations_assistmode_enum" USING "assistMode"::"text"::"public"."organizations_assistmode_enum"`);
    await queryRunner.query(`ALTER TABLE "organizations" ALTER COLUMN "assistMode" SET DEFAULT 'PLATFORM_KEY'`);
    await queryRunner.query(`DROP TYPE "public"."assist_mode_enum"`);

    await queryRunner.query(`CREATE TYPE "public"."organizations_runsprioritytier_enum" AS ENUM('HIGH', 'DEFAULT', 'LOW')`);
    await queryRunner.query(`ALTER TABLE "organizations" ALTER COLUMN "runsPriorityTier" DROP DEFAULT`);
    await queryRunner.query(`ALTER TABLE "organizations" ALTER COLUMN "runsPriorityTier" TYPE "public"."organizations_runsprioritytier_enum" USING "runsPriorityTier"::"text"::"public"."organizations_runsprioritytier_enum"`);
    await queryRunner.query(`ALTER TABLE "organizations" ALTER COLUMN "runsPriorityTier" SET DEFAULT 'DEFAULT'`);

    // ── M2 (reverse)
    await queryRunner.query(`DROP INDEX "public"."IDX_runners_active_heartbeat"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_triggers_pollingSecretRefId"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_triggers_signingSecretRefId"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_connector_instance_usages_flowId"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_connector_instance_usages_connectorInstanceId"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_connector_instances_secretRefId"`);
    await queryRunner.query(`DROP INDEX "public"."idx_refresh_token_sessions_expires_at"`);

    // ── H2 (reverse)
    await queryRunner.query(`DROP INDEX "public"."ix_users_facebook_user_id"`);
    await queryRunner.query(`DROP INDEX "public"."ix_users_apple_user_id"`);
    await queryRunner.query(`DROP INDEX "public"."ix_users_google_user_id"`);
    await queryRunner.query(`CREATE INDEX "IDX_users_facebookUserId" ON "users" ("facebookUserId")`);
    await queryRunner.query(`CREATE INDEX "IDX_users_appleUserId" ON "users" ("appleUserId")`);
    await queryRunner.query(`CREATE INDEX "IDX_users_googleUserId" ON "users" ("googleUserId")`);
  }
}
