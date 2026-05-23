import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Creates the `zendesk_installations` table.
 *
 * Each row represents one Zendesk OAuth installation for an org.
 * FKs:
 *   - organizationId → organizations(organizationId) ON DELETE CASCADE
 *   - accessTokenRefId  → secret_refs(secretRefId) ON DELETE RESTRICT
 *   - refreshTokenRefId → secret_refs(secretRefId) ON DELETE RESTRICT
 *
 * Indexes:
 *   - IX_zendesk_installations_org        on (organizationId)
 *   - UQ_zendesk_installations_org_subdomain on (organizationId, subdomain) — unique
 */
export class CreateZendeskInstallations1780950000000 implements MigrationInterface {
  name = 'CreateZendeskInstallations1780950000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "zendesk_installations" (
        "zendeskInstallationId" uuid NOT NULL DEFAULT uuidv7(),
        "organizationId"        uuid NOT NULL,
        "subdomain"             varchar(255) NOT NULL,
        "accessTokenRefId"      uuid NOT NULL,
        "refreshTokenRefId"     uuid NOT NULL,
        "scopes"                varchar(512) NOT NULL,
        "obtainedAt"            TIMESTAMP WITH TIME ZONE NOT NULL,
        "lastRefreshedAt"       TIMESTAMP WITH TIME ZONE,
        "deletedDate"           TIMESTAMP,
        "createdDate"           TIMESTAMP NOT NULL DEFAULT now(),
        "updatedDate"           TIMESTAMP NOT NULL DEFAULT now(),
        "modifiedByUserId"      uuid,
        CONSTRAINT "PK_zendesk_installations" PRIMARY KEY ("zendeskInstallationId")
      )
    `);

    await queryRunner.query(
      `CREATE INDEX "IX_zendesk_installations_org" ON "zendesk_installations" ("organizationId")`,
    );

    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_zendesk_installations_org_subdomain" ON "zendesk_installations" ("organizationId", "subdomain")`,
    );

    await queryRunner.query(`
      ALTER TABLE "zendesk_installations"
        ADD CONSTRAINT "FK_zendesk_installations_org"
          FOREIGN KEY ("organizationId")
          REFERENCES "organizations"("organizationId")
          ON UPDATE NO ACTION ON DELETE CASCADE,
        ADD CONSTRAINT "FK_zendesk_installations_accessTokenRef"
          FOREIGN KEY ("accessTokenRefId")
          REFERENCES "secret_refs"("secretRefId")
          ON UPDATE NO ACTION ON DELETE RESTRICT,
        ADD CONSTRAINT "FK_zendesk_installations_refreshTokenRef"
          FOREIGN KEY ("refreshTokenRefId")
          REFERENCES "secret_refs"("secretRefId")
          ON UPDATE NO ACTION ON DELETE RESTRICT,
        ADD CONSTRAINT "FK_zendesk_installations_modifiedByUser"
          FOREIGN KEY ("modifiedByUserId")
          REFERENCES "users"("userId")
          ON UPDATE NO ACTION ON DELETE NO ACTION
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "zendesk_installations"`);
  }
}
