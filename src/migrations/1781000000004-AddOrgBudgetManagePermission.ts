import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Seeds the ORG_BUDGET_MANAGE permission and assigns it to OWNER + ADMIN roles.
 *
 * Uses the rename/recreate pattern for the `permissions_permissionenum_enum`
 * Postgres enum (required because ALTER TYPE ADD VALUE cannot run inside a
 * transaction, and migrationsTransactionMode='each').
 *
 * Spec: meta/docs/superpowers/specs/2026-05-23-budget-cap-enforcement-design.md §5.5
 */
export class AddOrgBudgetManagePermission1781000000004 implements MigrationInterface {
  name = 'AddOrgBudgetManagePermission1781000000004';

  public async up(qr: QueryRunner): Promise<void> {
    await qr.query(`ALTER TYPE "public"."permissions_permissionenum_enum" RENAME TO "permissions_permissionenum_enum_old"`);
    await qr.query(
      `CREATE TYPE "public"."permissions_permissionenum_enum" AS ENUM(
        'SUPER_ADMIN_SUPER_ADMIN', 'PLATFORM_ADMIN', 'PLATFORM_IMPERSONATE',
        'ORGANIZATION_READ', 'ORGANIZATION_UPDATE', 'ORGANIZATION_DELETE',
        'FLOW_READ', 'FLOW_EDIT', 'FLOW_EXECUTE', 'FLOW_PUBLISH', 'FLOW_DELETE',
        'MEMBERSHIP_MANAGE', 'SECRET_MANAGE',
        'MANAGE_ORG_VAULT', 'VIEW_ORG_VAULT_STATUS',
        'TEMPLATE_CREATE_PLATFORM', 'TEMPLATE_CREATE_ORG', 'TEMPLATE_EDIT', 'TEMPLATE_DELETE',
        'CATEGORY_MANAGE',
        'ASSIST_PLATFORM_CONFIGURE', 'ASSIST_ORG_CONFIGURE',
        'CONNECTOR_MANAGE',
        'DASHBOARD_VIEW',
        'PRO_SERVICE_QUOTE_SUBMIT', 'PRO_SERVICE_QUOTE_VIEW', 'PRO_SERVICE_QUOTE_ADMIN',
        'ORG_DEPENDENCY_GRAPH_READ', 'ORG_DEPENDENCY_GRAPH_ADMIN',
        'ORG_BUDGET_MANAGE'
      )`,
    );
    await qr.query(`ALTER TABLE "permissions" ALTER COLUMN "permissionENUM" TYPE "public"."permissions_permissionenum_enum" USING "permissionENUM"::"text"::"public"."permissions_permissionenum_enum"`);
    await qr.query(`DROP TYPE "public"."permissions_permissionenum_enum_old"`);

    await qr.query(
      `INSERT INTO "permissions" ("permissionENUM", "name", "description")
       VALUES ('ORG_BUDGET_MANAGE', 'Manage Org Budget', 'Set organization budget caps for LLM usage.')
       ON CONFLICT ("permissionENUM") DO NOTHING`,
    );

    await qr.query(`
      INSERT INTO "role_permissions" ("roleId", "permissionId")
      SELECT r."roleId", p."permissionId"
      FROM "roles" r
      CROSS JOIN "permissions" p
      WHERE r."roleENUM" IN ('OWNER', 'ADMIN')
        AND p."permissionENUM" = 'ORG_BUDGET_MANAGE'
      ON CONFLICT DO NOTHING
    `);
  }

  public async down(qr: QueryRunner): Promise<void> {
    await qr.query(`DELETE FROM "role_permissions" WHERE "permissionId" IN (SELECT "permissionId" FROM "permissions" WHERE "permissionENUM" = 'ORG_BUDGET_MANAGE')`);
    await qr.query(`DELETE FROM "permissions" WHERE "permissionENUM" = 'ORG_BUDGET_MANAGE'`);
    await qr.query(`ALTER TYPE "public"."permissions_permissionenum_enum" RENAME TO "permissions_permissionenum_enum_old"`);
    await qr.query(
      `CREATE TYPE "public"."permissions_permissionenum_enum" AS ENUM(
        'SUPER_ADMIN_SUPER_ADMIN', 'PLATFORM_ADMIN', 'PLATFORM_IMPERSONATE',
        'ORGANIZATION_READ', 'ORGANIZATION_UPDATE', 'ORGANIZATION_DELETE',
        'FLOW_READ', 'FLOW_EDIT', 'FLOW_EXECUTE', 'FLOW_PUBLISH', 'FLOW_DELETE',
        'MEMBERSHIP_MANAGE', 'SECRET_MANAGE',
        'MANAGE_ORG_VAULT', 'VIEW_ORG_VAULT_STATUS',
        'TEMPLATE_CREATE_PLATFORM', 'TEMPLATE_CREATE_ORG', 'TEMPLATE_EDIT', 'TEMPLATE_DELETE',
        'CATEGORY_MANAGE',
        'ASSIST_PLATFORM_CONFIGURE', 'ASSIST_ORG_CONFIGURE',
        'CONNECTOR_MANAGE',
        'DASHBOARD_VIEW',
        'PRO_SERVICE_QUOTE_SUBMIT', 'PRO_SERVICE_QUOTE_VIEW', 'PRO_SERVICE_QUOTE_ADMIN',
        'ORG_DEPENDENCY_GRAPH_READ', 'ORG_DEPENDENCY_GRAPH_ADMIN'
      )`,
    );
    await qr.query(`ALTER TABLE "permissions" ALTER COLUMN "permissionENUM" TYPE "public"."permissions_permissionenum_enum" USING "permissionENUM"::"text"::"public"."permissions_permissionenum_enum"`);
    await qr.query(`DROP TYPE "public"."permissions_permissionenum_enum_old"`);
  }
}
