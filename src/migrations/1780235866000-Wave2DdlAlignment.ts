import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Wave 2 DDL alignment for the 2026-06-02 shared-dto code-review remediation.
 *
 * This is a SURGICAL, hand-authored forward migration. It applies ONLY the
 * intended Wave 2 deltas. `migration:generate` was NOT used as the source
 * because the svc entity<->InitialSchema baseline carries substantial
 * pre-existing naming drift (hash-named vs human-named FK/index constraints,
 * enum recreate-to-same-name) that would have buried these changes in noise and
 * would have DROPPED+RECREATED the partitioned `run_artifact` table instead of
 * renaming it. Each statement below was authored against a direct schema
 * inspection of the baseline DB.
 *
 * Findings already satisfied by the baseline (no DDL here — entity declaration
 * only): H8 (allowedAuthTypes already has no column DEFAULT), M11 (connector_
 * rate_limits already carries UQ_crl_global_default + UQ_crl_per_org partial
 * uniques), L18 (trigger_poll_cursors already has the triggerId FK + org index),
 * M16 (refresh_token_sessions.userId column already exists), N12 (connector
 * instances connectorId index retained), and the agents status enum (already
 * named agent_status_enum).
 */
export class Wave2DdlAlignment1780235866000 implements MigrationInterface {
  name = 'Wave2DdlAlignment1780235866000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // ── H1: explicit snake_case PG enum type names. Clean, data-preserving
    //        ALTER TYPE ... RENAME (NOT the drop/recreate migration:generate
    //        emits). The types are global, so renames work for the columns on
    //        the partitioned flow_runs / flow_run_vertex_results tables too. ──
    await queryRunner.query(`ALTER TYPE "public"."flow_runs_status_enum" RENAME TO "run_status_enum"`);
    await queryRunner.query(`ALTER TYPE "public"."flow_runs_triggeredby_enum" RENAME TO "run_trigger_enum"`);
    await queryRunner.query(`ALTER TYPE "public"."flow_runs_prioritytier_enum" RENAME TO "run_priority_tier_enum"`);
    await queryRunner.query(`ALTER TYPE "public"."flow_runs_kind_enum" RENAME TO "flow_run_kind_enum"`);
    await queryRunner.query(`ALTER TYPE "public"."flow_run_vertex_results_status_enum" RENAME TO "vertex_result_status_enum"`);
    await queryRunner.query(`ALTER TYPE "public"."roles_roleenum_enum" RENAME TO "role_enum"`);
    await queryRunner.query(`ALTER TYPE "public"."permissions_permissionenum_enum" RENAME TO "permission_enum"`);
    await queryRunner.query(`ALTER TYPE "public"."secret_refs_kind_enum" RENAME TO "secret_kind_enum"`);

    // ── M4: pluralize singular table names. run_artifact is a partitioned
    //        parent; renaming it keeps its attached partitions, and we rename
    //        the lone default partition for naming consistency. ──
    await queryRunner.query(`ALTER TABLE "run_artifact" RENAME TO "run_artifacts"`);
    await queryRunner.query(`ALTER TABLE "run_artifact_default" RENAME TO "run_artifacts_default"`);
    await queryRunner.query(`ALTER TABLE "platform_health_transition" RENAME TO "platform_health_transitions"`);

    // ── H12: users.emailOrUserName must be unique (was a non-unique btree index
    //        — duplicate-account race). Keep the separate trgm gin index. ──
    await queryRunner.query(`DROP INDEX "public"."IDX_2acb9ce7dd47fff6638dfa2e1c"`);
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_users_emailOrUserName" ON "users" ("emailOrUserName")`);

    // ── L17: index the OAuth social-login lookup columns. ──
    await queryRunner.query(`CREATE INDEX "IDX_users_googleUserId" ON "users" ("googleUserId")`);
    await queryRunner.query(`CREATE INDEX "IDX_users_appleUserId" ON "users" ("appleUserId")`);
    await queryRunner.query(`CREATE INDEX "IDX_users_facebookUserId" ON "users" ("facebookUserId")`);

    // ── H12: role_memberships uniqueness. The org-scoped constraint cannot cover
    //        platform grants (organizationId IS NULL is distinct under a plain
    //        UNIQUE), so add a partial unique for those. ──
    await queryRunner.query(`ALTER TABLE "role_memberships" ADD CONSTRAINT "UQ_role_memberships_user_role_org" UNIQUE ("userId", "roleId", "organizationId")`);
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_role_memberships_user_role_platform" ON "role_memberships" ("userId", "roleId") WHERE "organizationId" IS NULL`);

    // ── L17: impersonation "of this user, over time" compliance/audit index. ──
    await queryRunner.query(`CREATE INDEX "idx_imp_session_target_started" ON "impersonation_sessions" ("targetUserId", "startedAt")`);

    // ── L15: webhook_deliveries.direction varchar -> enum. Existing
    //        'inbound'/'outbound' values cast cleanly; default preserved. ──
    await queryRunner.query(`ALTER TABLE "webhook_deliveries" ALTER COLUMN "direction" DROP DEFAULT`);
    await queryRunner.query(`CREATE TYPE "public"."webhook_direction_enum" AS ENUM('inbound', 'outbound')`);
    await queryRunner.query(`ALTER TABLE "webhook_deliveries" ALTER COLUMN "direction" TYPE "public"."webhook_direction_enum" USING "direction"::"public"."webhook_direction_enum"`);
    await queryRunner.query(`ALTER TABLE "webhook_deliveries" ALTER COLUMN "direction" SET DEFAULT 'inbound'`);

    // ── M23: embed the StandardFields audit block on the org-vault tables,
    //        retiring the bespoke createdAt (createdDate is its successor). ──
    for (const table of ['organization_vaults', 'org_vault_recovery_shares']) {
      await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN "createdAt"`);
      await queryRunner.query(`ALTER TABLE "${table}" ADD "createdDate" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()`);
      await queryRunner.query(`ALTER TABLE "${table}" ADD "updatedDate" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()`);
      await queryRunner.query(`ALTER TABLE "${table}" ADD "deletedDate" TIMESTAMP WITH TIME ZONE`);
      await queryRunner.query(`ALTER TABLE "${table}" ADD "modifiedByUserId" uuid`);
      await queryRunner.query(`ALTER TABLE "${table}" ADD CONSTRAINT "FK_${table}_modifiedByUser" FOREIGN KEY ("modifiedByUserId") REFERENCES "users"("userId") ON DELETE NO ACTION ON UPDATE NO ACTION`);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // reverse M23
    for (const table of ['organization_vaults', 'org_vault_recovery_shares']) {
      await queryRunner.query(`ALTER TABLE "${table}" DROP CONSTRAINT "FK_${table}_modifiedByUser"`);
      await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN "modifiedByUserId"`);
      await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN "deletedDate"`);
      await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN "updatedDate"`);
      await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN "createdDate"`);
      await queryRunner.query(`ALTER TABLE "${table}" ADD "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()`);
    }

    // reverse L15
    await queryRunner.query(`ALTER TABLE "webhook_deliveries" ALTER COLUMN "direction" DROP DEFAULT`);
    await queryRunner.query(`ALTER TABLE "webhook_deliveries" ALTER COLUMN "direction" TYPE character varying(10) USING "direction"::text`);
    await queryRunner.query(`ALTER TABLE "webhook_deliveries" ALTER COLUMN "direction" SET DEFAULT 'inbound'`);
    await queryRunner.query(`DROP TYPE "public"."webhook_direction_enum"`);

    // reverse L17 impersonation
    await queryRunner.query(`DROP INDEX "public"."idx_imp_session_target_started"`);

    // reverse H12 role_memberships
    await queryRunner.query(`DROP INDEX "public"."UQ_role_memberships_user_role_platform"`);
    await queryRunner.query(`ALTER TABLE "role_memberships" DROP CONSTRAINT "UQ_role_memberships_user_role_org"`);

    // reverse L17 social indexes
    await queryRunner.query(`DROP INDEX "public"."IDX_users_facebookUserId"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_users_appleUserId"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_users_googleUserId"`);

    // reverse H12 email unique
    await queryRunner.query(`DROP INDEX "public"."UQ_users_emailOrUserName"`);
    await queryRunner.query(`CREATE INDEX "IDX_2acb9ce7dd47fff6638dfa2e1c" ON "users" ("emailOrUserName")`);

    // reverse M4
    await queryRunner.query(`ALTER TABLE "platform_health_transitions" RENAME TO "platform_health_transition"`);
    await queryRunner.query(`ALTER TABLE "run_artifacts_default" RENAME TO "run_artifact_default"`);
    await queryRunner.query(`ALTER TABLE "run_artifacts" RENAME TO "run_artifact"`);

    // reverse H1 enum renames
    await queryRunner.query(`ALTER TYPE "public"."secret_kind_enum" RENAME TO "secret_refs_kind_enum"`);
    await queryRunner.query(`ALTER TYPE "public"."permission_enum" RENAME TO "permissions_permissionenum_enum"`);
    await queryRunner.query(`ALTER TYPE "public"."role_enum" RENAME TO "roles_roleenum_enum"`);
    await queryRunner.query(`ALTER TYPE "public"."vertex_result_status_enum" RENAME TO "flow_run_vertex_results_status_enum"`);
    await queryRunner.query(`ALTER TYPE "public"."flow_run_kind_enum" RENAME TO "flow_runs_kind_enum"`);
    await queryRunner.query(`ALTER TYPE "public"."run_priority_tier_enum" RENAME TO "flow_runs_prioritytier_enum"`);
    await queryRunner.query(`ALTER TYPE "public"."run_trigger_enum" RENAME TO "flow_runs_triggeredby_enum"`);
    await queryRunner.query(`ALTER TYPE "public"."run_status_enum" RENAME TO "flow_runs_status_enum"`);
  }
}
