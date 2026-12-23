import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds DOCUSIGN_OAUTH2 (runner-060-03) to the Postgres type of the connectors' auth types. Without it
 * ConnectorSeedService fails at the start: the DocuSign connector allows this type. Nothing in this
 * migration uses the value, which Postgres would refuse in the same transaction.
 *
 * A connection stores its type only when its connector allows more than one, so those from before have
 * none. They get the one that there was, also those of Monday, which got its second type without this.
 */
export class AddDocusignOauth2AuthType1781430000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE public.connectors_authtype_enum ADD VALUE IF NOT EXISTS 'DOCUSIGN_OAUTH2';`);
    await queryRunner.query(`UPDATE "connector_instances" i SET "authType" = 'API_KEY' FROM "connectors" c
      WHERE c."connectorId" = i."connectorId" AND c.vendor IN ('docusign', 'monday') AND i."authType" IS NULL`);
  }

  public down(_queryRunner: QueryRunner): Promise<void> {
    throw new Error('Postgres cannot remove a value of an enum. Roll back the application; the unused value does no harm.');
  }
}
