import { MigrationInterface, QueryRunner } from "typeorm";

export class TemplateManagementFoundation1777838522388 implements MigrationInterface {
    name = 'TemplateManagementFoundation1777838522388'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "Categories" ("categoryId" uuid NOT NULL DEFAULT uuid_generate_v4(), "name" character varying(64) NOT NULL, "icon" character varying(64) NOT NULL, "color" character varying(16) NOT NULL, "description" text, "createdBy" uuid, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_10c1b454629a8cef1a75818564c" PRIMARY KEY ("categoryId"))`);
        await queryRunner.query(`CREATE INDEX "IDX_cd58dc215dab78085045279614" ON "Categories" ("createdBy") `);
        await queryRunner.query(`CREATE TYPE "public"."Templates_scope_enum" AS ENUM('PLATFORM', 'ORG')`);
        await queryRunner.query(`CREATE TABLE "Templates" ("templateId" uuid NOT NULL DEFAULT uuid_generate_v4(), "scope" "public"."Templates_scope_enum" NOT NULL, "organizationId" uuid, "name" character varying(255) NOT NULL, "description" text, "icon" character varying(64), "gradient" character varying(32), "nodes" jsonb NOT NULL, "edges" jsonb NOT NULL, "createdBy" uuid, "updatedBy" uuid, "archivedAt" TIMESTAMP WITH TIME ZONE, "deletedAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "ck_template_scope_org_coherence" CHECK (("scope" = 'PLATFORM' AND "organizationId" IS NULL)
   OR ("scope" = 'ORG' AND "organizationId" IS NOT NULL)), CONSTRAINT "PK_11c1b126d78371d296e4ec0dbdf" PRIMARY KEY ("templateId"))`);
        await queryRunner.query(`CREATE INDEX "IDX_440a963a05a7657c8e9ccb1f8f" ON "Templates" ("organizationId") `);
        await queryRunner.query(`CREATE INDEX "IDX_37d289d0f906edf33085ac57d2" ON "Templates" ("createdBy") `);
        await queryRunner.query(`CREATE INDEX "IDX_776a55ca67cf6ab41a2fb70f1e" ON "Templates" ("archivedAt") `);
        await queryRunner.query(`CREATE TABLE "TemplateCategories" ("templateId" uuid NOT NULL, "categoryId" uuid NOT NULL, CONSTRAINT "PK_33d11233cc84cc01dea6cd1493c" PRIMARY KEY ("templateId", "categoryId"))`);
        await queryRunner.query(`CREATE INDEX "IDX_353edc13cc3955a3cffa80b7c6" ON "TemplateCategories" ("templateId") `);
        await queryRunner.query(`CREATE INDEX "IDX_86205c172fab27ab6f929b4760" ON "TemplateCategories" ("categoryId") `);
        await queryRunner.query(`ALTER TABLE "Flows" ADD "basedOnTemplateId" uuid`);
        await queryRunner.query(`ALTER TYPE "public"."Permissions_permissionenum_enum" RENAME TO "Permissions_permissionenum_enum_old"`);
        await queryRunner.query(`CREATE TYPE "public"."Permissions_permissionenum_enum" AS ENUM('SUPER_ADMIN_SUPER_ADMIN', 'PLATFORM_ADMIN', 'ORGANIZATION_READ', 'ORGANIZATION_UPDATE', 'ORGANIZATION_DELETE', 'FLOW_READ', 'FLOW_EDIT', 'FLOW_EXECUTE', 'MEMBERSHIP_MANAGE', 'SECRET_MANAGE', 'TEMPLATE_CREATE_PLATFORM', 'TEMPLATE_CREATE_ORG', 'TEMPLATE_EDIT', 'TEMPLATE_DELETE', 'CATEGORY_MANAGE')`);
        await queryRunner.query(`ALTER TABLE "Permissions" ALTER COLUMN "permissionENUM" TYPE "public"."Permissions_permissionenum_enum" USING "permissionENUM"::"text"::"public"."Permissions_permissionenum_enum"`);
        await queryRunner.query(`DROP TYPE "public"."Permissions_permissionenum_enum_old"`);
        await queryRunner.query(`ALTER TABLE "Flows" ALTER COLUMN "data" SET DEFAULT '{"nodes":[],"edges":[],"viewport":{"x":0,"y":0,"zoom":1}}'`);
        await queryRunner.query(`CREATE INDEX "IDX_eb2f7db1d2514243f5cadd4c07" ON "Flows" ("basedOnTemplateId") `);
        await queryRunner.query(`ALTER TABLE "Templates" ADD CONSTRAINT "FK_440a963a05a7657c8e9ccb1f8fc" FOREIGN KEY ("organizationId") REFERENCES "Organizations"("organizationId") ON DELETE CASCADE ON UPDATE NO ACTION`);
        await queryRunner.query(`ALTER TABLE "Flows" ADD CONSTRAINT "FK_eb2f7db1d2514243f5cadd4c078" FOREIGN KEY ("basedOnTemplateId") REFERENCES "Templates"("templateId") ON DELETE SET NULL ON UPDATE NO ACTION`);
        await queryRunner.query(`ALTER TABLE "TemplateCategories" ADD CONSTRAINT "FK_353edc13cc3955a3cffa80b7c6d" FOREIGN KEY ("templateId") REFERENCES "Templates"("templateId") ON DELETE CASCADE ON UPDATE CASCADE`);
        await queryRunner.query(`ALTER TABLE "TemplateCategories" ADD CONSTRAINT "FK_86205c172fab27ab6f929b4760e" FOREIGN KEY ("categoryId") REFERENCES "Categories"("categoryId") ON DELETE CASCADE ON UPDATE CASCADE`);
        await queryRunner.query(
            `CREATE UNIQUE INDEX "uq_category_name_lower" ON "Categories" (LOWER("name"))`,
        );
        await queryRunner.query(
            `CREATE UNIQUE INDEX "uq_template_name_per_scope" ON "Templates" (
               COALESCE("organizationId", '00000000-0000-0000-0000-000000000000'),
               LOWER("name")
             )`,
        );
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX "uq_template_name_per_scope"`);
        await queryRunner.query(`DROP INDEX "uq_category_name_lower"`);
        await queryRunner.query(`ALTER TABLE "TemplateCategories" DROP CONSTRAINT "FK_86205c172fab27ab6f929b4760e"`);
        await queryRunner.query(`ALTER TABLE "TemplateCategories" DROP CONSTRAINT "FK_353edc13cc3955a3cffa80b7c6d"`);
        await queryRunner.query(`ALTER TABLE "Flows" DROP CONSTRAINT "FK_eb2f7db1d2514243f5cadd4c078"`);
        await queryRunner.query(`ALTER TABLE "Templates" DROP CONSTRAINT "FK_440a963a05a7657c8e9ccb1f8fc"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_eb2f7db1d2514243f5cadd4c07"`);
        await queryRunner.query(`ALTER TABLE "Flows" ALTER COLUMN "data" SET DEFAULT '{"edges": [], "nodes": [], "viewport": {"x": 0, "y": 0, "zoom": 1}}'`);
        await queryRunner.query(`CREATE TYPE "public"."Permissions_permissionenum_enum_old" AS ENUM('SUPER_ADMIN_SUPER_ADMIN', 'PLATFORM_ADMIN', 'ORGANIZATION_READ', 'ORGANIZATION_UPDATE', 'ORGANIZATION_DELETE', 'FLOW_READ', 'FLOW_EDIT', 'FLOW_EXECUTE', 'MEMBERSHIP_MANAGE', 'SECRET_MANAGE')`);
        await queryRunner.query(`ALTER TABLE "Permissions" ALTER COLUMN "permissionENUM" TYPE "public"."Permissions_permissionenum_enum_old" USING "permissionENUM"::"text"::"public"."Permissions_permissionenum_enum_old"`);
        await queryRunner.query(`DROP TYPE "public"."Permissions_permissionenum_enum"`);
        await queryRunner.query(`ALTER TYPE "public"."Permissions_permissionenum_enum_old" RENAME TO "Permissions_permissionenum_enum"`);
        await queryRunner.query(`ALTER TABLE "Flows" DROP COLUMN "basedOnTemplateId"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_86205c172fab27ab6f929b4760"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_353edc13cc3955a3cffa80b7c6"`);
        await queryRunner.query(`DROP TABLE "TemplateCategories"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_776a55ca67cf6ab41a2fb70f1e"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_37d289d0f906edf33085ac57d2"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_440a963a05a7657c8e9ccb1f8f"`);
        await queryRunner.query(`DROP TABLE "Templates"`);
        await queryRunner.query(`DROP TYPE "public"."Templates_scope_enum"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_cd58dc215dab78085045279614"`);
        await queryRunner.query(`DROP TABLE "Categories"`);
    }

}
