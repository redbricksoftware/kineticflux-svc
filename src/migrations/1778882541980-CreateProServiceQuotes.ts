import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Creates the Pro Service Quotes feature tables, extends the permissions
 * Postgres enum to include the three new permission values, and seeds
 * the permission rows.
 *
 * Role→permission wiring is handled at boot by RbacSeedService (GRANT_MATRIX)
 * once the permission rows exist.
 *
 * Uses the rename/recreate pattern for the Postgres enum extension because
 * ALTER TYPE ADD VALUE is not transactional. Same pattern as
 * 1778100000001, 1778100000004, 1778700000001.
 */
export class CreateProServiceQuotes1778882541980 implements MigrationInterface {
  name = 'CreateProServiceQuotes1778882541980';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // ------------------------------------------------------------------ //
    // 1. Extend permissions_permissionenum_enum                           //
    // ------------------------------------------------------------------ //
    await queryRunner.query(
      `ALTER TYPE "public"."permissions_permissionenum_enum" RENAME TO "permissions_permissionenum_enum_old"`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."permissions_permissionenum_enum" AS ENUM(
        'SUPER_ADMIN_SUPER_ADMIN', 'PLATFORM_ADMIN',
        'ORGANIZATION_READ', 'ORGANIZATION_UPDATE', 'ORGANIZATION_DELETE',
        'FLOW_READ', 'FLOW_EDIT', 'FLOW_EXECUTE', 'FLOW_PUBLISH',
        'MEMBERSHIP_MANAGE', 'SECRET_MANAGE',
        'MANAGE_ORG_VAULT', 'VIEW_ORG_VAULT_STATUS',
        'TEMPLATE_CREATE_PLATFORM', 'TEMPLATE_CREATE_ORG', 'TEMPLATE_EDIT', 'TEMPLATE_DELETE',
        'CATEGORY_MANAGE',
        'ASSIST_PLATFORM_CONFIGURE', 'ASSIST_ORG_CONFIGURE',
        'CONNECTOR_MANAGE',
        'DASHBOARD_VIEW',
        'PRO_SERVICE_QUOTE_SUBMIT',
        'PRO_SERVICE_QUOTE_VIEW',
        'PRO_SERVICE_QUOTE_ADMIN'
      )`,
    );
    await queryRunner.query(
      `ALTER TABLE "permissions" ALTER COLUMN "permissionENUM" TYPE "public"."permissions_permissionenum_enum" USING "permissionENUM"::"text"::"public"."permissions_permissionenum_enum"`,
    );
    await queryRunner.query(`DROP TYPE "public"."permissions_permissionenum_enum_old"`);

    // ------------------------------------------------------------------ //
    // 2. Seed the three new permission rows                               //
    //    RbacSeedService handles role→permission grants at boot.          //
    // ------------------------------------------------------------------ //
    await queryRunner.query(
      `INSERT INTO "permissions" ("permissionENUM", "name", "description")
       VALUES
         ('PRO_SERVICE_QUOTE_SUBMIT', 'Submit Pro Service Quote', 'Submit a pro-service quote request'),
         ('PRO_SERVICE_QUOTE_VIEW',   'View Pro Service Quote',   'View own/org pro-service quotes'),
         ('PRO_SERVICE_QUOTE_ADMIN',  'Admin Pro Service Quotes', 'Cross-tenant admin for pro-service quotes')
       ON CONFLICT ("permissionENUM") DO NOTHING`,
    );

    // ------------------------------------------------------------------ //
    // 3. quote_status_enum + quote_close_reason_enum                      //
    // ------------------------------------------------------------------ //
    await queryRunner.query(`CREATE TYPE "quote_status_enum" AS ENUM ('OPEN', 'IN_PROGRESS', 'CLOSED')`);
    await queryRunner.query(
      `CREATE TYPE "quote_close_reason_enum" AS ENUM ('RESOLVED', 'REJECTED_BY_REQUESTER', 'REJECTED_BY_ADMIN')`,
    );

    // ------------------------------------------------------------------ //
    // 4. pro_service_quotes                                               //
    // ------------------------------------------------------------------ //
    await queryRunner.query(`
      CREATE TABLE "pro_service_quotes" (
        "id"                    uuid         NOT NULL DEFAULT uuidv7(),
        "organizationId"        uuid         NOT NULL,
        "flowId"                uuid,
        "requesterUserId"       uuid         NOT NULL,
        "status"                "quote_status_enum" NOT NULL DEFAULT 'OPEN',
        "assignedAdminUserId"   uuid,
        "estimatedMinutesLow"   integer      NOT NULL,
        "estimatedMinutesHigh"  integer      NOT NULL,
        "rateLowPerHour"        numeric(10,2),
        "rateHighPerHour"       numeric(10,2),
        "headlineSummary"       varchar(240) NOT NULL,
        "narrative"             text         NOT NULL,
        "conversationSummary"   text,
        "orgNotes"              text,
        "adminNotes"            text,
        "submittedAt"           timestamptz  NOT NULL,
        "inProgressAt"          timestamptz,
        "closedAt"              timestamptz,
        "closedByUserId"        uuid,
        "closeReason"           "quote_close_reason_enum",
        "createdAt"             timestamptz  NOT NULL DEFAULT now(),
        "updatedAt"             timestamptz  NOT NULL DEFAULT now(),
        CONSTRAINT "pk_pro_service_quotes"         PRIMARY KEY ("id"),
        CONSTRAINT "fk_pro_service_quotes_org"     FOREIGN KEY ("organizationId")      REFERENCES "organizations"("organizationId") ON DELETE CASCADE,
        CONSTRAINT "fk_pro_service_quotes_flow"    FOREIGN KEY ("flowId")              REFERENCES "flows"("flowId")                 ON DELETE SET NULL,
        CONSTRAINT "fk_pro_service_quotes_req"     FOREIGN KEY ("requesterUserId")     REFERENCES "users"("userId")                 ON DELETE RESTRICT,
        CONSTRAINT "fk_pro_service_quotes_admin"   FOREIGN KEY ("assignedAdminUserId") REFERENCES "users"("userId")                 ON DELETE SET NULL,
        CONSTRAINT "fk_pro_service_quotes_closed"  FOREIGN KEY ("closedByUserId")      REFERENCES "users"("userId")                 ON DELETE SET NULL
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "ix_pro_service_quotes_org_status_created" ON "pro_service_quotes" ("organizationId", "status", "createdAt")`,
    );
    await queryRunner.query(
      `CREATE INDEX "ix_pro_service_quotes_status_created" ON "pro_service_quotes" ("status", "createdAt")`,
    );
    await queryRunner.query(`CREATE INDEX "ix_pro_service_quotes_flow_id" ON "pro_service_quotes" ("flowId")`);

    // ------------------------------------------------------------------ //
    // 5. pro_service_quote_settings (singleton row)                       //
    // ------------------------------------------------------------------ //
    await queryRunner.query(`
      CREATE TABLE "pro_service_quote_settings" (
        "id"                       text        NOT NULL,
        "defaultRateLowPerHour"    numeric(10,2),
        "defaultRateHighPerHour"   numeric(10,2),
        "webhookUrl"               text,
        "webhookSecretEncrypted"   text,
        "updatedByUserId"          uuid,
        "updatedAt"                timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "pk_pro_service_quote_settings"           PRIMARY KEY ("id"),
        CONSTRAINT "ck_pro_service_quote_settings_singleton" CHECK ("id" = 'singleton'),
        CONSTRAINT "fk_pro_service_quote_settings_user"      FOREIGN KEY ("updatedByUserId") REFERENCES "users"("userId") ON DELETE SET NULL
      )
    `);
    await queryRunner.query(
      `INSERT INTO "pro_service_quote_settings" ("id") VALUES ('singleton') ON CONFLICT DO NOTHING`,
    );

    // ------------------------------------------------------------------ //
    // 6. org_pro_service_configs                                          //
    // ------------------------------------------------------------------ //
    await queryRunner.query(`
      CREATE TABLE "org_pro_service_configs" (
        "organizationId"   uuid         NOT NULL,
        "rateLowPerHour"   numeric(10,2),
        "rateHighPerHour"  numeric(10,2),
        "updatedAt"        timestamptz  NOT NULL DEFAULT now(),
        CONSTRAINT "pk_org_pro_service_configs"  PRIMARY KEY ("organizationId"),
        CONSTRAINT "fk_org_pro_service_configs_org" FOREIGN KEY ("organizationId") REFERENCES "organizations"("organizationId") ON DELETE CASCADE
      )
    `);

    // ------------------------------------------------------------------ //
    // 7. component_integration_minutes                                    //
    // ------------------------------------------------------------------ //
    await queryRunner.query(`
      CREATE TABLE "component_integration_minutes" (
        "componentName"    text        NOT NULL,
        "minutesLow"       integer     NOT NULL,
        "minutesHigh"      integer     NOT NULL,
        "updatedByUserId"  uuid,
        "updatedAt"        timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "pk_component_integration_minutes" PRIMARY KEY ("componentName"),
        CONSTRAINT "fk_component_integration_minutes_user" FOREIGN KEY ("updatedByUserId") REFERENCES "users"("userId") ON DELETE SET NULL
      )
    `);

    // ------------------------------------------------------------------ //
    // 8. flows.proServiceQuoteActive column                               //
    // ------------------------------------------------------------------ //
    await queryRunner.query(
      `ALTER TABLE "flows" ADD COLUMN "proServiceQuoteActive" boolean NOT NULL DEFAULT false`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Reverse order
    await queryRunner.query(`ALTER TABLE "flows" DROP COLUMN "proServiceQuoteActive"`);
    await queryRunner.query(`DROP TABLE "component_integration_minutes"`);
    await queryRunner.query(`DROP TABLE "org_pro_service_configs"`);
    await queryRunner.query(`DROP TABLE "pro_service_quote_settings"`);
    await queryRunner.query(`DROP TABLE "pro_service_quotes"`);
    await queryRunner.query(`DROP TYPE "quote_close_reason_enum"`);
    await queryRunner.query(`DROP TYPE "quote_status_enum"`);

    // Remove role_permissions grants first (FK is ON DELETE NO ACTION)
    await queryRunner.query(
      `DELETE FROM "role_permissions" WHERE "permissionId" IN (
        SELECT "permissionId" FROM "permissions"
        WHERE "permissionENUM" IN ('PRO_SERVICE_QUOTE_SUBMIT', 'PRO_SERVICE_QUOTE_VIEW', 'PRO_SERVICE_QUOTE_ADMIN')
      )`,
    );

    // Remove seeded permissions (RbacSeedService grants flow from them)
    await queryRunner.query(
      `DELETE FROM "permissions" WHERE "permissionENUM" IN ('PRO_SERVICE_QUOTE_SUBMIT', 'PRO_SERVICE_QUOTE_VIEW', 'PRO_SERVICE_QUOTE_ADMIN')`,
    );

    // Shrink permissions enum back
    await queryRunner.query(
      `ALTER TYPE "public"."permissions_permissionenum_enum" RENAME TO "permissions_permissionenum_enum_old"`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."permissions_permissionenum_enum" AS ENUM(
        'SUPER_ADMIN_SUPER_ADMIN', 'PLATFORM_ADMIN',
        'ORGANIZATION_READ', 'ORGANIZATION_UPDATE', 'ORGANIZATION_DELETE',
        'FLOW_READ', 'FLOW_EDIT', 'FLOW_EXECUTE', 'FLOW_PUBLISH',
        'MEMBERSHIP_MANAGE', 'SECRET_MANAGE',
        'MANAGE_ORG_VAULT', 'VIEW_ORG_VAULT_STATUS',
        'TEMPLATE_CREATE_PLATFORM', 'TEMPLATE_CREATE_ORG', 'TEMPLATE_EDIT', 'TEMPLATE_DELETE',
        'CATEGORY_MANAGE',
        'ASSIST_PLATFORM_CONFIGURE', 'ASSIST_ORG_CONFIGURE',
        'CONNECTOR_MANAGE',
        'DASHBOARD_VIEW'
      )`,
    );
    await queryRunner.query(
      `ALTER TABLE "permissions" ALTER COLUMN "permissionENUM" TYPE "public"."permissions_permissionenum_enum" USING "permissionENUM"::"text"::"public"."permissions_permissionenum_enum"`,
    );
    await queryRunner.query(`DROP TYPE "public"."permissions_permissionenum_enum_old"`);
  }
}
