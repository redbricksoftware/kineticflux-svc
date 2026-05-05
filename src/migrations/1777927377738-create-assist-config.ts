import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateAssistConfig1777927377738 implements MigrationInterface {
  name = 'CreateAssistConfig1777927377738';

  async up(qr: QueryRunner): Promise<void> {
    // Enums
    await qr.query(`CREATE TYPE "assist_mode_enum" AS ENUM ('DISABLED', 'ORG_KEY', 'PLATFORM_KEY')`);
    await qr.query(`CREATE TYPE "assist_provider_enum" AS ENUM ('ANTHROPIC')`);

    // AssistPlatformConfig
    await qr.query(`
      CREATE TABLE "AssistPlatformConfig" (
        "assistPlatformConfigId" uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        "provider" "assist_provider_enum" NOT NULL,
        "modelId" text NOT NULL,
        "apiKeyVaultPath" text,
        "updatedByUserId" uuid,
        "modifiedByUserId" uuid,
        "deletedDate" TIMESTAMP,
        "createdDate" TIMESTAMP NOT NULL DEFAULT now(),
        "updatedDate" TIMESTAMP NOT NULL DEFAULT now(),
        CONSTRAINT "FK_AssistPlatformConfig_modifiedByUser" FOREIGN KEY ("modifiedByUserId")
          REFERENCES "Users"("userId") ON DELETE NO ACTION ON UPDATE NO ACTION
      )
    `);

    // AssistOrgConfig
    await qr.query(`
      CREATE TABLE "AssistOrgConfig" (
        "organizationId" uuid PRIMARY KEY,
        "provider" "assist_provider_enum" NOT NULL,
        "modelId" text NOT NULL,
        "apiKeySecretRefId" uuid,
        "updatedByUserId" uuid,
        "modifiedByUserId" uuid,
        "deletedDate" TIMESTAMP,
        "createdDate" TIMESTAMP NOT NULL DEFAULT now(),
        "updatedDate" TIMESTAMP NOT NULL DEFAULT now(),
        CONSTRAINT "FK_AssistOrgConfig_org" FOREIGN KEY ("organizationId")
          REFERENCES "Organizations"("organizationId") ON DELETE CASCADE,
        CONSTRAINT "FK_AssistOrgConfig_modifiedByUser" FOREIGN KEY ("modifiedByUserId")
          REFERENCES "Users"("userId") ON DELETE NO ACTION ON UPDATE NO ACTION
      )
    `);

    // Organizations.assistMode
    await qr.query(`
      ALTER TABLE "Organizations"
      ADD COLUMN "assistMode" "assist_mode_enum" NOT NULL DEFAULT 'PLATFORM_KEY'
    `);

    // Extend the Permissions enum to include ASSIST_PLATFORM_CONFIGURE and ASSIST_ORG_CONFIGURE
    await qr.query(`ALTER TYPE "public"."Permissions_permissionenum_enum" RENAME TO "Permissions_permissionenum_enum_old"`);
    await qr.query(
      `CREATE TYPE "public"."Permissions_permissionenum_enum" AS ENUM('SUPER_ADMIN_SUPER_ADMIN', 'PLATFORM_ADMIN', 'ORGANIZATION_READ', 'ORGANIZATION_UPDATE', 'ORGANIZATION_DELETE', 'FLOW_READ', 'FLOW_EDIT', 'FLOW_EXECUTE', 'MEMBERSHIP_MANAGE', 'SECRET_MANAGE', 'TEMPLATE_CREATE_PLATFORM', 'TEMPLATE_CREATE_ORG', 'TEMPLATE_EDIT', 'TEMPLATE_DELETE', 'CATEGORY_MANAGE', 'ASSIST_PLATFORM_CONFIGURE', 'ASSIST_ORG_CONFIGURE')`,
    );
    await qr.query(
      `ALTER TABLE "Permissions" ALTER COLUMN "permissionENUM" TYPE "public"."Permissions_permissionenum_enum" USING "permissionENUM"::"text"::"public"."Permissions_permissionenum_enum"`,
    );
    await qr.query(`DROP TYPE "public"."Permissions_permissionenum_enum_old"`);

    // Permission seed — name is NOT NULL on the Permissions table
    await qr.query(`
      INSERT INTO "Permissions" ("name", "permissionENUM", "description")
      VALUES
        ('ASSIST_PLATFORM_CONFIGURE', 'ASSIST_PLATFORM_CONFIGURE', 'Configure platform-wide Assist provider/model/key'),
        ('ASSIST_ORG_CONFIGURE', 'ASSIST_ORG_CONFIGURE', 'Configure own org''s Assist mode and ORG_KEY config')
      ON CONFLICT ("permissionENUM") DO NOTHING
    `);

    // Role-permission seed — PLATFORM_ADMIN + SUPER_ADMIN get both
    await qr.query(`
      INSERT INTO "RolePermissions" ("roleId", "permissionId")
      SELECT r."roleId", p."permissionId"
      FROM "Roles" r, "Permissions" p
      WHERE r."roleENUM" IN ('PLATFORM_ADMIN', 'SUPER_ADMIN')
        AND p."permissionENUM" IN ('ASSIST_PLATFORM_CONFIGURE', 'ASSIST_ORG_CONFIGURE')
      ON CONFLICT DO NOTHING
    `);
    // OWNER + ADMIN get ASSIST_ORG_CONFIGURE only
    await qr.query(`
      INSERT INTO "RolePermissions" ("roleId", "permissionId")
      SELECT r."roleId", p."permissionId"
      FROM "Roles" r, "Permissions" p
      WHERE r."roleENUM" IN ('OWNER', 'ADMIN')
        AND p."permissionENUM" = 'ASSIST_ORG_CONFIGURE'
      ON CONFLICT DO NOTHING
    `);
  }

  async down(qr: QueryRunner): Promise<void> {
    // Remove role-permission seeds
    await qr.query(`
      DELETE FROM "RolePermissions" WHERE "permissionId" IN (
        SELECT "permissionId" FROM "Permissions"
        WHERE "permissionENUM" IN ('ASSIST_PLATFORM_CONFIGURE', 'ASSIST_ORG_CONFIGURE')
      )
    `);
    await qr.query(`DELETE FROM "Permissions" WHERE "permissionENUM" IN ('ASSIST_PLATFORM_CONFIGURE', 'ASSIST_ORG_CONFIGURE')`);

    // Revert the Permissions enum
    await qr.query(`ALTER TYPE "public"."Permissions_permissionenum_enum" RENAME TO "Permissions_permissionenum_enum_old"`);
    await qr.query(
      `CREATE TYPE "public"."Permissions_permissionenum_enum" AS ENUM('SUPER_ADMIN_SUPER_ADMIN', 'PLATFORM_ADMIN', 'ORGANIZATION_READ', 'ORGANIZATION_UPDATE', 'ORGANIZATION_DELETE', 'FLOW_READ', 'FLOW_EDIT', 'FLOW_EXECUTE', 'MEMBERSHIP_MANAGE', 'SECRET_MANAGE', 'TEMPLATE_CREATE_PLATFORM', 'TEMPLATE_CREATE_ORG', 'TEMPLATE_EDIT', 'TEMPLATE_DELETE', 'CATEGORY_MANAGE')`,
    );
    await qr.query(
      `ALTER TABLE "Permissions" ALTER COLUMN "permissionENUM" TYPE "public"."Permissions_permissionenum_enum" USING "permissionENUM"::"text"::"public"."Permissions_permissionenum_enum"`,
    );
    await qr.query(`DROP TYPE "public"."Permissions_permissionenum_enum_old"`);

    await qr.query(`ALTER TABLE "Organizations" DROP COLUMN "assistMode"`);
    await qr.query(`DROP TABLE "AssistOrgConfig"`);
    await qr.query(`DROP TABLE "AssistPlatformConfig"`);
    await qr.query(`DROP TYPE "assist_provider_enum"`);
    await qr.query(`DROP TYPE "assist_mode_enum"`);
  }
}
