import { MigrationInterface, QueryRunner } from 'typeorm';

/** What the OAuth callbacks have called their secrets so far. Before svc-040-02 without the id of the account. */
const OAUTH_NAMES = '^((AdRoll|Airtable|Google|Gusto|Intercom|Jira|Linear|LinkedIn|M365|Microsoft 365|Microsoft Dynamics 365|Monday\\.com|Notion|Pinterest|Power BI|RingCentral|Shopify|Slack|Square|Xero|Zendesk|Zoom) OAuth( — |$)|QuickBooks Online — )';

/** What svc made a secret `s` for, by its name. */
const BY_NAME = (s: string) => `CASE
      WHEN starts_with(${s}."name", 'connector-instance:') THEN 'CONNECTION'
      WHEN starts_with(${s}."name", '__assist_user_key__') THEN 'ASSIST_USER'
      WHEN starts_with(${s}."name", '__assist_org_key__') THEN 'ASSIST_ORG'
      WHEN starts_with(${s}."name", 'token-svc/') THEN 'BILLING' END::"secret_made_for_enum"`;

/**
 * What svc made a secret for (svc-951-01, svc-951-02, svc-951-03): null when a
 * person made it. Flows and other connections only get those.
 *
 * Existing rows get it from what has said so until now, the name and the account id
 * on the connection. Tokens from before that id was stored, and those that a new
 * sign-in has replaced, can only be told by the name that the callback gave them. A
 * person can have used such a name for a secret of kind GENERIC too: a flow does not
 * get that one any more, and they have to add it again under another name.
 *
 * THE TRIGGERS. An earlier version of svc that still runs during the deployment
 * does not set the column.
 */
export class AddSecretRefsMadeFor1781370000000 implements MigrationInterface {
  name = 'AddSecretRefsMadeFor1781370000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TYPE "secret_made_for_enum" AS ENUM ('CONNECTION', 'OAUTH', 'ASSIST_USER', 'ASSIST_ORG', 'BILLING')`);
    await queryRunner.query(`ALTER TABLE "secret_refs" ADD COLUMN "madeFor" "secret_made_for_enum"`);

    await queryRunner.query(`CREATE FUNCTION "secret_refs_made_for"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW."madeFor" := ${BY_NAME('NEW')};
        RETURN NEW;
      END $$`);
    await queryRunner.query(`CREATE TRIGGER "TRG_secret_refs_made_for" BEFORE INSERT ON "secret_refs" FOR EACH ROW WHEN (NEW."madeFor" IS NULL) EXECUTE FUNCTION "secret_refs_made_for"()`);
    await queryRunner.query(`CREATE FUNCTION "connector_instances_made_for"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE "secret_refs" SET "madeFor" = 'OAUTH' WHERE "secretRefId" = NEW."secretRefId" AND "organizationId" = NEW."organizationId" AND "madeFor" IS NULL;
        RETURN NULL;
      END $$`);
    await queryRunner.query(`CREATE TRIGGER "TRG_connector_instances_made_for" AFTER INSERT OR UPDATE OF "secretRefId", "metadata" ON "connector_instances" FOR EACH ROW
      WHEN (NEW."secretRefId" IS NOT NULL AND NEW."metadata" ->> 'oauthAccountId' IS NOT NULL) EXECUTE FUNCTION "connector_instances_made_for"()`);

    await queryRunner.query(`UPDATE "secret_refs" s SET "madeFor" = ${BY_NAME('s')} WHERE ${BY_NAME('s')} IS NOT NULL`);
    await queryRunner.query(
      `UPDATE "secret_refs" s SET "madeFor" = 'OAUTH'
       WHERE s."madeFor" IS NULL
         AND ((s."kind" = 'GENERIC' AND s."name" ~ $1)
           OR EXISTS (SELECT 1 FROM "connector_instances" c WHERE c."organizationId" = s."organizationId" AND c."secretRefId" = s."secretRefId" AND c."metadata" ->> 'oauthAccountId' IS NOT NULL))`,
      [OAUTH_NAMES],
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TRIGGER "TRG_connector_instances_made_for" ON "connector_instances"`);
    await queryRunner.query(`DROP FUNCTION "connector_instances_made_for"()`);
    await queryRunner.query(`DROP TRIGGER "TRG_secret_refs_made_for" ON "secret_refs"`);
    await queryRunner.query(`DROP FUNCTION "secret_refs_made_for"()`);
    await queryRunner.query(`ALTER TABLE "secret_refs" DROP COLUMN "madeFor"`);
    await queryRunner.query(`DROP TYPE "secret_made_for_enum"`);
  }
}
