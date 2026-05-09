import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Creates the `connectors` (catalog) and `connector_instances` (per-org) tables.
 *
 * Three new enum types:
 *   - connectors_category_enum
 *   - connectors_authtype_enum
 *   - connectors_status_enum
 *
 * `connectors` is platform-wide (no organizationId column). Seeded at boot by
 * ConnectorSeedService (Phase 1b). `connector_instances` is org-scoped with a
 * FK to connectors (ON DELETE RESTRICT) and optionally to secret_refs
 * (ON DELETE RESTRICT).
 */
export class AddConnectorTables1778100000005 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    // --- Enum types ---
    await queryRunner.query(
      `CREATE TYPE "public"."connectors_category_enum" AS ENUM('HR_PAYROLL', 'COMMUNICATIONS', 'FINANCE', 'LLM', 'DATA', 'DEVTOOLS', 'OTHER')`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."connectors_authtype_enum" AS ENUM('OAUTH2', 'API_KEY', 'BASIC', 'MTLS_OAUTH2', 'NONE')`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."connectors_status_enum" AS ENUM('ALPHA', 'BETA', 'GA', 'DEPRECATED')`,
    );

    // --- connectors table (catalog — platform-wide) ---
    await queryRunner.query(`
      CREATE TABLE "connectors" (
        "connectorId" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "vendor" text NOT NULL,
        "displayName" text NOT NULL,
        "category" "public"."connectors_category_enum" NOT NULL,
        "icon" text,
        "authType" "public"."connectors_authtype_enum" NOT NULL,
        "docsUrl" text,
        "status" "public"."connectors_status_enum" NOT NULL DEFAULT 'GA',
        "deprecationNote" text,
        "deletedDate" TIMESTAMP,
        "createdDate" TIMESTAMP NOT NULL DEFAULT now(),
        "updatedDate" TIMESTAMP NOT NULL DEFAULT now(),
        "modifiedByUserId" uuid,
        CONSTRAINT "PK_connectors" PRIMARY KEY ("connectorId"),
        CONSTRAINT "UQ_connectors_vendor" UNIQUE ("vendor")
      )
    `);
    await queryRunner.query(
      `ALTER TABLE "connectors"
        ADD CONSTRAINT "FK_connectors_modifiedByUser" FOREIGN KEY ("modifiedByUserId") REFERENCES "users"("userId") ON UPDATE NO ACTION ON DELETE NO ACTION`,
    );

    // --- connector_instances table (per-org) ---
    await queryRunner.query(`
      CREATE TABLE "connector_instances" (
        "connectorInstanceId" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "organizationId" uuid NOT NULL,
        "connectorId" uuid NOT NULL,
        "name" text NOT NULL,
        "secretRefId" uuid,
        "enabled" boolean NOT NULL DEFAULT true,
        "lastUsedAt" TIMESTAMP WITH TIME ZONE,
        "metadata" jsonb,
        "deletedDate" TIMESTAMP,
        "createdDate" TIMESTAMP NOT NULL DEFAULT now(),
        "updatedDate" TIMESTAMP NOT NULL DEFAULT now(),
        "modifiedByUserId" uuid,
        CONSTRAINT "PK_connector_instances" PRIMARY KEY ("connectorInstanceId"),
        CONSTRAINT "UQ_connector_instances_org_name" UNIQUE ("organizationId", "name")
      )
    `);

    await queryRunner.query(`CREATE INDEX "IDX_connector_instances_organizationId" ON "connector_instances" ("organizationId")`);
    await queryRunner.query(`CREATE INDEX "IDX_connector_instances_connectorId" ON "connector_instances" ("connectorId")`);
    await queryRunner.query(`CREATE INDEX "IX_connector_instances_org_connector" ON "connector_instances" ("organizationId", "connectorId")`);

    await queryRunner.query(`
      ALTER TABLE "connector_instances"
        ADD CONSTRAINT "FK_connector_instances_org" FOREIGN KEY ("organizationId") REFERENCES "organizations"("organizationId") ON UPDATE NO ACTION ON DELETE NO ACTION,
        ADD CONSTRAINT "FK_connector_instances_connector" FOREIGN KEY ("connectorId") REFERENCES "connectors"("connectorId") ON UPDATE NO ACTION ON DELETE RESTRICT,
        ADD CONSTRAINT "FK_connector_instances_secretRef" FOREIGN KEY ("secretRefId") REFERENCES "secret_refs"("secretRefId") ON UPDATE NO ACTION ON DELETE RESTRICT,
        ADD CONSTRAINT "FK_connector_instances_modifiedByUser" FOREIGN KEY ("modifiedByUserId") REFERENCES "users"("userId") ON UPDATE NO ACTION ON DELETE NO ACTION
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "connector_instances"`);
    await queryRunner.query(`DROP TABLE "connectors"`);
    await queryRunner.query(`DROP TYPE "public"."connectors_status_enum"`);
    await queryRunner.query(`DROP TYPE "public"."connectors_authtype_enum"`);
    await queryRunner.query(`DROP TYPE "public"."connectors_category_enum"`);
  }
}
