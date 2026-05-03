import { MigrationInterface, QueryRunner } from 'typeorm';

export class InitialRbacAndOrganization1777752451251 implements MigrationInterface {
  name = 'InitialRbacAndOrganization1777752451251';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "Organizations" ("organizationId" uuid NOT NULL DEFAULT uuid_generate_v4(), "name" character varying NOT NULL, "slug" character varying NOT NULL, "isActive" boolean NOT NULL DEFAULT true, "modifiedByUserId" uuid, "deletedDate" TIMESTAMP, "createdDate" TIMESTAMP NOT NULL DEFAULT now(), "updatedDate" TIMESTAMP NOT NULL DEFAULT now(), CONSTRAINT "PK_451fcf43681806be08c228ef8ea" PRIMARY KEY ("organizationId"))`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_8bd09b06709293d57faa3e19a3" ON "Organizations" ("slug") `,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."Permissions_permissionenum_enum" AS ENUM('SUPER_ADMIN_SUPER_ADMIN', 'PLATFORM_ADMIN', 'ORGANIZATION_READ', 'ORGANIZATION_UPDATE', 'ORGANIZATION_DELETE', 'FLOW_READ', 'FLOW_EDIT', 'FLOW_EXECUTE', 'MEMBERSHIP_MANAGE', 'SECRET_MANAGE')`,
    );
    await queryRunner.query(
      `CREATE TABLE "Permissions" ("permissionId" uuid NOT NULL DEFAULT uuid_generate_v4(), "name" character varying NOT NULL, "description" character varying, "permissionENUM" "public"."Permissions_permissionenum_enum" NOT NULL, "modifiedByUserId" uuid, "deletedDate" TIMESTAMP, "createdDate" TIMESTAMP NOT NULL DEFAULT now(), "updatedDate" TIMESTAMP NOT NULL DEFAULT now(), CONSTRAINT "PK_a55c3b2e8348cb9fd2096e890ab" PRIMARY KEY ("permissionId"))`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_2fb092a4748ef0ad4276d0b913" ON "Permissions" ("permissionENUM") `,
    );
    await queryRunner.query(
      `CREATE TABLE "RolePermissions" ("rolePermissionId" uuid NOT NULL DEFAULT uuid_generate_v4(), "roleId" uuid NOT NULL, "permissionId" uuid NOT NULL, "modifiedByUserId" uuid, "deletedDate" TIMESTAMP, "createdDate" TIMESTAMP NOT NULL DEFAULT now(), "updatedDate" TIMESTAMP NOT NULL DEFAULT now(), CONSTRAINT "PK_d2259a9d138470796aed002c670" PRIMARY KEY ("rolePermissionId"))`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."Roles_roleenum_enum" AS ENUM('VIEWER', 'MEMBER', 'OPERATOR', 'ADMIN', 'OWNER', 'PLATFORM_ADMIN', 'SUPER_ADMIN')`,
    );
    await queryRunner.query(
      `CREATE TABLE "Roles" ("roleId" uuid NOT NULL DEFAULT uuid_generate_v4(), "name" character varying NOT NULL, "description" character varying, "roleENUM" "public"."Roles_roleenum_enum", "modifiedByUserId" uuid, "deletedDate" TIMESTAMP, "createdDate" TIMESTAMP NOT NULL DEFAULT now(), "updatedDate" TIMESTAMP NOT NULL DEFAULT now(), CONSTRAINT "PK_063641821e80743e4c3eb788515" PRIMARY KEY ("roleId"))`,
    );
    await queryRunner.query(
      `CREATE TABLE "RoleMemberships" ("roleMembershipId" uuid NOT NULL DEFAULT uuid_generate_v4(), "roleId" uuid NOT NULL, "userId" uuid NOT NULL, "organizationId" uuid, "isActive" boolean NOT NULL DEFAULT true, "deactivatedAt" TIMESTAMP, "modifiedByUserId" uuid, "deletedDate" TIMESTAMP, "createdDate" TIMESTAMP NOT NULL DEFAULT now(), "updatedDate" TIMESTAMP NOT NULL DEFAULT now(), CONSTRAINT "PK_28c41349f329e39eb6ab9c1d42e" PRIMARY KEY ("roleMembershipId"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cbbe4293773d831a8b8c6142c1" ON "RoleMemberships" ("userId", "organizationId") `,
    );
    await queryRunner.query(
      `CREATE TABLE "Users" ("userId" uuid NOT NULL DEFAULT uuid_generate_v4(), "emailOrUserName" character varying NOT NULL, "name" character varying NOT NULL, "hashedPassword" character varying, "verificationCode" uuid NOT NULL DEFAULT uuid_generate_v4(), "verificationCodeExpiry" TIMESTAMP, "userVerified" boolean NOT NULL DEFAULT false, "googleUserId" character varying, "appleUserId" character varying, "facebookUserId" character varying, "tokenVersion" integer NOT NULL DEFAULT '0', "preferredLanguage" character varying(5), "preferredTheme" character varying(16), "notificationPreferences" jsonb, "isAccountActive" boolean NOT NULL DEFAULT true, "modifiedByUserId" uuid, "deletedDate" TIMESTAMP, "createdDate" TIMESTAMP NOT NULL DEFAULT now(), "updatedDate" TIMESTAMP NOT NULL DEFAULT now(), CONSTRAINT "PK_a06d29e81a4b836dddfd684ab87" PRIMARY KEY ("userId"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_8b74cb05fe7261a0e01731ca17" ON "Users" ("emailOrUserName") `,
    );
    await queryRunner.query(
      `CREATE TABLE "RefreshTokenSessions" ("refreshTokenSessionId" uuid NOT NULL DEFAULT uuid_generate_v4(), "refreshTokenHash" character varying NOT NULL, "platform" character varying(16) NOT NULL DEFAULT 'web', "deviceInfo" character varying(512), "lastUsed" TIMESTAMP NOT NULL DEFAULT now(), "expiresAt" TIMESTAMP NOT NULL, "userId" uuid NOT NULL, "modifiedByUserId" uuid, "deletedDate" TIMESTAMP, "createdDate" TIMESTAMP NOT NULL DEFAULT now(), "updatedDate" TIMESTAMP NOT NULL DEFAULT now(), CONSTRAINT "PK_41f2737727db06c1ac2fbbbd1c9" PRIMARY KEY ("refreshTokenSessionId"))`,
    );
    await queryRunner.query(
      `ALTER TABLE "Organizations" ADD CONSTRAINT "FK_2682bf7fd3f98f9d84a60a90c2e" FOREIGN KEY ("modifiedByUserId") REFERENCES "Users"("userId") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "Permissions" ADD CONSTRAINT "FK_ff75a5f10d613f082c9e572da3c" FOREIGN KEY ("modifiedByUserId") REFERENCES "Users"("userId") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "RolePermissions" ADD CONSTRAINT "FK_5bc4baf52e29432973ac9ebf90a" FOREIGN KEY ("roleId") REFERENCES "Roles"("roleId") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "RolePermissions" ADD CONSTRAINT "FK_2c2887cb39b3141958851e6fbdc" FOREIGN KEY ("permissionId") REFERENCES "Permissions"("permissionId") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "RolePermissions" ADD CONSTRAINT "FK_084cd928a1e1b40c655f456c106" FOREIGN KEY ("modifiedByUserId") REFERENCES "Users"("userId") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "Roles" ADD CONSTRAINT "FK_5716704a44cc06f006df3c02d26" FOREIGN KEY ("modifiedByUserId") REFERENCES "Users"("userId") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "RoleMemberships" ADD CONSTRAINT "FK_17d78d8faec79c73e2292d2b3ed" FOREIGN KEY ("roleId") REFERENCES "Roles"("roleId") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "RoleMemberships" ADD CONSTRAINT "FK_300d1dfb4970fee62c9802475fe" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "RoleMemberships" ADD CONSTRAINT "FK_fccb395e4d9959b0a9104267f16" FOREIGN KEY ("organizationId") REFERENCES "Organizations"("organizationId") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "RoleMemberships" ADD CONSTRAINT "FK_220951e97cbc200ebdffa680301" FOREIGN KEY ("modifiedByUserId") REFERENCES "Users"("userId") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "Users" ADD CONSTRAINT "FK_affadd1870a92bf0e2b359f01d7" FOREIGN KEY ("modifiedByUserId") REFERENCES "Users"("userId") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "RefreshTokenSessions" ADD CONSTRAINT "FK_ce31f173bdeb70608efe055d8e3" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "RefreshTokenSessions" ADD CONSTRAINT "FK_e6649c0ccbeccab1b3e0ad7b411" FOREIGN KEY ("modifiedByUserId") REFERENCES "Users"("userId") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "RefreshTokenSessions" DROP CONSTRAINT "FK_e6649c0ccbeccab1b3e0ad7b411"`,
    );
    await queryRunner.query(
      `ALTER TABLE "RefreshTokenSessions" DROP CONSTRAINT "FK_ce31f173bdeb70608efe055d8e3"`,
    );
    await queryRunner.query(
      `ALTER TABLE "Users" DROP CONSTRAINT "FK_affadd1870a92bf0e2b359f01d7"`,
    );
    await queryRunner.query(
      `ALTER TABLE "RoleMemberships" DROP CONSTRAINT "FK_220951e97cbc200ebdffa680301"`,
    );
    await queryRunner.query(
      `ALTER TABLE "RoleMemberships" DROP CONSTRAINT "FK_fccb395e4d9959b0a9104267f16"`,
    );
    await queryRunner.query(
      `ALTER TABLE "RoleMemberships" DROP CONSTRAINT "FK_300d1dfb4970fee62c9802475fe"`,
    );
    await queryRunner.query(
      `ALTER TABLE "RoleMemberships" DROP CONSTRAINT "FK_17d78d8faec79c73e2292d2b3ed"`,
    );
    await queryRunner.query(
      `ALTER TABLE "Roles" DROP CONSTRAINT "FK_5716704a44cc06f006df3c02d26"`,
    );
    await queryRunner.query(
      `ALTER TABLE "RolePermissions" DROP CONSTRAINT "FK_084cd928a1e1b40c655f456c106"`,
    );
    await queryRunner.query(
      `ALTER TABLE "RolePermissions" DROP CONSTRAINT "FK_2c2887cb39b3141958851e6fbdc"`,
    );
    await queryRunner.query(
      `ALTER TABLE "RolePermissions" DROP CONSTRAINT "FK_5bc4baf52e29432973ac9ebf90a"`,
    );
    await queryRunner.query(
      `ALTER TABLE "Permissions" DROP CONSTRAINT "FK_ff75a5f10d613f082c9e572da3c"`,
    );
    await queryRunner.query(
      `ALTER TABLE "Organizations" DROP CONSTRAINT "FK_2682bf7fd3f98f9d84a60a90c2e"`,
    );
    await queryRunner.query(`DROP TABLE "RefreshTokenSessions"`);
    await queryRunner.query(
      `DROP INDEX "public"."IDX_8b74cb05fe7261a0e01731ca17"`,
    );
    await queryRunner.query(`DROP TABLE "Users"`);
    await queryRunner.query(
      `DROP INDEX "public"."IDX_cbbe4293773d831a8b8c6142c1"`,
    );
    await queryRunner.query(`DROP TABLE "RoleMemberships"`);
    await queryRunner.query(`DROP TABLE "Roles"`);
    await queryRunner.query(`DROP TYPE "public"."Roles_roleenum_enum"`);
    await queryRunner.query(`DROP TABLE "RolePermissions"`);
    await queryRunner.query(
      `DROP INDEX "public"."IDX_2fb092a4748ef0ad4276d0b913"`,
    );
    await queryRunner.query(`DROP TABLE "Permissions"`);
    await queryRunner.query(
      `DROP TYPE "public"."Permissions_permissionenum_enum"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_8bd09b06709293d57faa3e19a3"`,
    );
    await queryRunner.query(`DROP TABLE "Organizations"`);
  }
}
