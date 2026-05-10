import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Follow-up to `1777945000000-rename-tables-snake-case.ts`. Normalizes
 * constraint, index, and enum-type names so identifiers stay consistent
 * with their owning table now that tables are plural snake_case.
 *
 * Out of scope: TypeORM's auto-generated UUID-suffix names
 * (`PK_<32-hex>`, `FK_<32-hex>`, `IDX_<32-hex>`) — those don't embed
 * the table name so they don't need renaming.
 *
 * Each `ALTER TYPE ... RENAME TO ...` is wrapped in a `DO $$` block that
 * checks `pg_type` for existence first. This makes the migration idempotent
 * and safe against fresh rebuilds where, for example, `FlowRuns_kind_enum`
 * was never created (the `kind` column was added as `varchar(16)`, not as
 * an enum, in `1777862411187-AddFlowRunKindAndTargetVertexId.ts`).
 */
export class RenameConstraintsAndEnumTypes1777946000000 implements MigrationInterface {
  name = 'RenameConstraintsAndEnumTypes1777946000000';

  async up(qr: QueryRunner): Promise<void> {
    // ----- Constraints (PK / FK / Unique) with old table names embedded -----
    await qr.query(`ALTER TABLE "assist_org_configs" RENAME CONSTRAINT "AssistOrgConfig_pkey" TO "assist_org_configs_pkey"`);
    await qr.query(`ALTER TABLE "assist_org_configs" RENAME CONSTRAINT "FK_AssistOrgConfig_modifiedByUser" TO "FK_assist_org_configs_modifiedByUser"`);
    await qr.query(`ALTER TABLE "assist_org_configs" RENAME CONSTRAINT "FK_AssistOrgConfig_org" TO "FK_assist_org_configs_org"`);
    await qr.query(`ALTER TABLE "assist_platform_configs" RENAME CONSTRAINT "AssistPlatformConfig_pkey" TO "assist_platform_configs_pkey"`);
    await qr.query(`ALTER TABLE "assist_platform_configs" RENAME CONSTRAINT "FK_AssistPlatformConfig_modifiedByUser" TO "FK_assist_platform_configs_modifiedByUser"`);
    await qr.query(`ALTER TABLE "flow_secret_bindings" RENAME CONSTRAINT "FK_FlowSecretBindings_organizationId" TO "FK_flow_secret_bindings_organizationId"`);
    await qr.query(`ALTER TABLE "flow_secret_bindings" RENAME CONSTRAINT "UQ_FlowSecretBindings_flow_node_field" TO "UQ_flow_secret_bindings_flow_node_field"`);
    await qr.query(`ALTER TABLE "secret_access_logs" RENAME CONSTRAINT "SecretAccessLogs_pkey" TO "secret_access_logs_pkey"`);
    await qr.query(`ALTER TABLE "secret_refs" RENAME CONSTRAINT "UQ_SecretRefs_org_name" TO "UQ_secret_refs_org_name"`);
    await qr.query(`ALTER TABLE "assist_conversations" RENAME CONSTRAINT "assist_conversation_pkey" TO "assist_conversations_pkey"`);
    await qr.query(`ALTER TABLE "assist_messages" RENAME CONSTRAINT "assist_message_pkey" TO "assist_messages_pkey"`);

    // ----- Standalone indexes with old table names embedded -----
    await qr.query(`ALTER INDEX "IDX_FlowSecretBindings_organizationId" RENAME TO "IDX_flow_secret_bindings_organizationId"`);
    await qr.query(`ALTER INDEX "IX_FlowSecretBindings_secretRef_flow" RENAME TO "IX_flow_secret_bindings_secretRef_flow"`);
    await qr.query(`ALTER INDEX "assist_conversation_active_per_flow" RENAME TO "assist_conversations_active_per_flow"`);
    await qr.query(`ALTER INDEX "assist_message_by_conversation" RENAME TO "assist_messages_by_conversation"`);

    // ----- Enum types (TypeORM-generated `<table>_<column>_enum`) -----
    // Wrapped in idempotent existence checks: some of these were never
    // created on fresh databases (e.g. FlowRuns_kind_enum), and rerunning
    // after a partial rebuild must not abort the transaction.
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'FlowRuns_kind_enum') THEN
          EXECUTE 'ALTER TYPE "FlowRuns_kind_enum" RENAME TO "flow_runs_kind_enum"';
        END IF;
      END $$;
    `);
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'FlowRuns_prioritytier_enum') THEN
          EXECUTE 'ALTER TYPE "FlowRuns_prioritytier_enum" RENAME TO "flow_runs_prioritytier_enum"';
        END IF;
      END $$;
    `);
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'FlowRuns_status_enum') THEN
          EXECUTE 'ALTER TYPE "FlowRuns_status_enum" RENAME TO "flow_runs_status_enum"';
        END IF;
      END $$;
    `);
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'FlowRuns_triggeredby_enum') THEN
          EXECUTE 'ALTER TYPE "FlowRuns_triggeredby_enum" RENAME TO "flow_runs_triggeredby_enum"';
        END IF;
      END $$;
    `);
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'Organizations_runsprioritytier_enum') THEN
          EXECUTE 'ALTER TYPE "Organizations_runsprioritytier_enum" RENAME TO "organizations_runsprioritytier_enum"';
        END IF;
      END $$;
    `);
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'Permissions_permissionenum_enum') THEN
          EXECUTE 'ALTER TYPE "Permissions_permissionenum_enum" RENAME TO "permissions_permissionenum_enum"';
        END IF;
      END $$;
    `);
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'Roles_roleenum_enum') THEN
          EXECUTE 'ALTER TYPE "Roles_roleenum_enum" RENAME TO "roles_roleenum_enum"';
        END IF;
      END $$;
    `);
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'SecretAccessLogs_action_enum') THEN
          EXECUTE 'ALTER TYPE "SecretAccessLogs_action_enum" RENAME TO "secret_access_logs_action_enum"';
        END IF;
      END $$;
    `);
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'SecretAccessLogs_actortype_enum') THEN
          EXECUTE 'ALTER TYPE "SecretAccessLogs_actortype_enum" RENAME TO "secret_access_logs_actortype_enum"';
        END IF;
      END $$;
    `);
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'SecretAccessLogs_source_enum') THEN
          EXECUTE 'ALTER TYPE "SecretAccessLogs_source_enum" RENAME TO "secret_access_logs_source_enum"';
        END IF;
      END $$;
    `);
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'SecretRefs_kind_enum') THEN
          EXECUTE 'ALTER TYPE "SecretRefs_kind_enum" RENAME TO "secret_refs_kind_enum"';
        END IF;
      END $$;
    `);
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'Templates_scope_enum') THEN
          EXECUTE 'ALTER TYPE "Templates_scope_enum" RENAME TO "templates_scope_enum"';
        END IF;
      END $$;
    `);
  }

  async down(qr: QueryRunner): Promise<void> {
    // Reverse renames, also wrapped in existence checks so the down path
    // is symmetric and idempotent.
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'templates_scope_enum') THEN
          EXECUTE 'ALTER TYPE "templates_scope_enum" RENAME TO "Templates_scope_enum"';
        END IF;
      END $$;
    `);
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'secret_refs_kind_enum') THEN
          EXECUTE 'ALTER TYPE "secret_refs_kind_enum" RENAME TO "SecretRefs_kind_enum"';
        END IF;
      END $$;
    `);
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'secret_access_logs_source_enum') THEN
          EXECUTE 'ALTER TYPE "secret_access_logs_source_enum" RENAME TO "SecretAccessLogs_source_enum"';
        END IF;
      END $$;
    `);
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'secret_access_logs_actortype_enum') THEN
          EXECUTE 'ALTER TYPE "secret_access_logs_actortype_enum" RENAME TO "SecretAccessLogs_actortype_enum"';
        END IF;
      END $$;
    `);
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'secret_access_logs_action_enum') THEN
          EXECUTE 'ALTER TYPE "secret_access_logs_action_enum" RENAME TO "SecretAccessLogs_action_enum"';
        END IF;
      END $$;
    `);
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'roles_roleenum_enum') THEN
          EXECUTE 'ALTER TYPE "roles_roleenum_enum" RENAME TO "Roles_roleenum_enum"';
        END IF;
      END $$;
    `);
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'permissions_permissionenum_enum') THEN
          EXECUTE 'ALTER TYPE "permissions_permissionenum_enum" RENAME TO "Permissions_permissionenum_enum"';
        END IF;
      END $$;
    `);
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'organizations_runsprioritytier_enum') THEN
          EXECUTE 'ALTER TYPE "organizations_runsprioritytier_enum" RENAME TO "Organizations_runsprioritytier_enum"';
        END IF;
      END $$;
    `);
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'flow_runs_triggeredby_enum') THEN
          EXECUTE 'ALTER TYPE "flow_runs_triggeredby_enum" RENAME TO "FlowRuns_triggeredby_enum"';
        END IF;
      END $$;
    `);
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'flow_runs_status_enum') THEN
          EXECUTE 'ALTER TYPE "flow_runs_status_enum" RENAME TO "FlowRuns_status_enum"';
        END IF;
      END $$;
    `);
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'flow_runs_prioritytier_enum') THEN
          EXECUTE 'ALTER TYPE "flow_runs_prioritytier_enum" RENAME TO "FlowRuns_prioritytier_enum"';
        END IF;
      END $$;
    `);
    await qr.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'flow_runs_kind_enum') THEN
          EXECUTE 'ALTER TYPE "flow_runs_kind_enum" RENAME TO "FlowRuns_kind_enum"';
        END IF;
      END $$;
    `);

    await qr.query(`ALTER INDEX "assist_messages_by_conversation" RENAME TO "assist_message_by_conversation"`);
    await qr.query(`ALTER INDEX "assist_conversations_active_per_flow" RENAME TO "assist_conversation_active_per_flow"`);
    await qr.query(`ALTER INDEX "IX_flow_secret_bindings_secretRef_flow" RENAME TO "IX_FlowSecretBindings_secretRef_flow"`);
    await qr.query(`ALTER INDEX "IDX_flow_secret_bindings_organizationId" RENAME TO "IDX_FlowSecretBindings_organizationId"`);

    await qr.query(`ALTER TABLE "assist_messages" RENAME CONSTRAINT "assist_messages_pkey" TO "assist_message_pkey"`);
    await qr.query(`ALTER TABLE "assist_conversations" RENAME CONSTRAINT "assist_conversations_pkey" TO "assist_conversation_pkey"`);
    await qr.query(`ALTER TABLE "secret_refs" RENAME CONSTRAINT "UQ_secret_refs_org_name" TO "UQ_SecretRefs_org_name"`);
    await qr.query(`ALTER TABLE "secret_access_logs" RENAME CONSTRAINT "secret_access_logs_pkey" TO "SecretAccessLogs_pkey"`);
    await qr.query(`ALTER TABLE "flow_secret_bindings" RENAME CONSTRAINT "UQ_flow_secret_bindings_flow_node_field" TO "UQ_FlowSecretBindings_flow_node_field"`);
    await qr.query(`ALTER TABLE "flow_secret_bindings" RENAME CONSTRAINT "FK_flow_secret_bindings_organizationId" TO "FK_FlowSecretBindings_organizationId"`);
    await qr.query(`ALTER TABLE "assist_platform_configs" RENAME CONSTRAINT "FK_assist_platform_configs_modifiedByUser" TO "FK_AssistPlatformConfig_modifiedByUser"`);
    await qr.query(`ALTER TABLE "assist_platform_configs" RENAME CONSTRAINT "assist_platform_configs_pkey" TO "AssistPlatformConfig_pkey"`);
    await qr.query(`ALTER TABLE "assist_org_configs" RENAME CONSTRAINT "FK_assist_org_configs_org" TO "FK_AssistOrgConfig_org"`);
    await qr.query(`ALTER TABLE "assist_org_configs" RENAME CONSTRAINT "FK_assist_org_configs_modifiedByUser" TO "FK_AssistOrgConfig_modifiedByUser"`);
    await qr.query(`ALTER TABLE "assist_org_configs" RENAME CONSTRAINT "assist_org_configs_pkey" TO "AssistOrgConfig_pkey"`);
  }
}
