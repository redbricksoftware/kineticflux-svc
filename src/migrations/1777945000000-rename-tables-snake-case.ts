import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Renames every PascalCase table to plural snake_case to match the
 * project naming convention (`processes/conventions/naming.md`).
 *
 * Also pluralizes the two snake_case-but-singular Assist tables.
 *
 * `component_ai_metadata` is already conformant — `metadata` is the
 * grammatical plural of `metadatum`.
 *
 * Constraint, index, and enum-type names that embed the old table
 * names are normalized in the follow-up migration
 * `1777946000000-rename-constraints-and-enum-types.ts`.
 */
export class RenameTablesSnakeCase1777945000000 implements MigrationInterface {
  name = 'RenameTablesSnakeCase1777945000000';

  async up(qr: QueryRunner): Promise<void> {
    await qr.query(`ALTER TABLE "AssistOrgConfig" RENAME TO "assist_org_configs"`);
    await qr.query(`ALTER TABLE "AssistPlatformConfig" RENAME TO "assist_platform_configs"`);
    await qr.query(`ALTER TABLE "Categories" RENAME TO "categories"`);
    await qr.query(`ALTER TABLE "FlowRuns" RENAME TO "flow_runs"`);
    await qr.query(`ALTER TABLE "FlowSecretBindings" RENAME TO "flow_secret_bindings"`);
    await qr.query(`ALTER TABLE "Flows" RENAME TO "flows"`);
    await qr.query(`ALTER TABLE "Organizations" RENAME TO "organizations"`);
    await qr.query(`ALTER TABLE "Permissions" RENAME TO "permissions"`);
    await qr.query(`ALTER TABLE "RefreshTokenSessions" RENAME TO "refresh_token_sessions"`);
    await qr.query(`ALTER TABLE "RoleMemberships" RENAME TO "role_memberships"`);
    await qr.query(`ALTER TABLE "RolePermissions" RENAME TO "role_permissions"`);
    await qr.query(`ALTER TABLE "Roles" RENAME TO "roles"`);
    await qr.query(`ALTER TABLE "SecretAccessLogs" RENAME TO "secret_access_logs"`);
    await qr.query(`ALTER TABLE "SecretRefs" RENAME TO "secret_refs"`);
    await qr.query(`ALTER TABLE "TemplateCategories" RENAME TO "template_categories"`);
    await qr.query(`ALTER TABLE "Templates" RENAME TO "templates"`);
    await qr.query(`ALTER TABLE "Users" RENAME TO "users"`);
    await qr.query(`ALTER TABLE "assist_conversation" RENAME TO "assist_conversations"`);
    await qr.query(`ALTER TABLE "assist_message" RENAME TO "assist_messages"`);
  }

  async down(qr: QueryRunner): Promise<void> {
    await qr.query(`ALTER TABLE "assist_messages" RENAME TO "assist_message"`);
    await qr.query(`ALTER TABLE "assist_conversations" RENAME TO "assist_conversation"`);
    await qr.query(`ALTER TABLE "users" RENAME TO "Users"`);
    await qr.query(`ALTER TABLE "templates" RENAME TO "Templates"`);
    await qr.query(`ALTER TABLE "template_categories" RENAME TO "TemplateCategories"`);
    await qr.query(`ALTER TABLE "secret_refs" RENAME TO "SecretRefs"`);
    await qr.query(`ALTER TABLE "secret_access_logs" RENAME TO "SecretAccessLogs"`);
    await qr.query(`ALTER TABLE "roles" RENAME TO "Roles"`);
    await qr.query(`ALTER TABLE "role_permissions" RENAME TO "RolePermissions"`);
    await qr.query(`ALTER TABLE "role_memberships" RENAME TO "RoleMemberships"`);
    await qr.query(`ALTER TABLE "refresh_token_sessions" RENAME TO "RefreshTokenSessions"`);
    await qr.query(`ALTER TABLE "permissions" RENAME TO "Permissions"`);
    await qr.query(`ALTER TABLE "organizations" RENAME TO "Organizations"`);
    await qr.query(`ALTER TABLE "flows" RENAME TO "Flows"`);
    await qr.query(`ALTER TABLE "flow_secret_bindings" RENAME TO "FlowSecretBindings"`);
    await qr.query(`ALTER TABLE "flow_runs" RENAME TO "FlowRuns"`);
    await qr.query(`ALTER TABLE "categories" RENAME TO "Categories"`);
    await qr.query(`ALTER TABLE "assist_platform_configs" RENAME TO "AssistPlatformConfig"`);
    await qr.query(`ALTER TABLE "assist_org_configs" RENAME TO "AssistOrgConfig"`);
  }
}
