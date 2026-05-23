import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Drops the `zendesk_installations` table, which was replaced by the
 * generic `connector_instances` plumbing (ConnectorInstance entity +
 * ConnectorAuthTypeENUM.ZENDESK_API_TOKEN / ZENDESK_OAUTH2).
 *
 * down() re-creates the table verbatim from
 * 1780950000000-CreateZendeskInstallations.ts for rollback symmetry.
 */
export class DropZendeskInstallations1781000000002 implements MigrationInterface {
  name = 'DropZendeskInstallations1781000000002';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "zendesk_installations"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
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
}
