import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddConnectorAuthTypeEnumValues1781650000000 implements MigrationInterface {
  name = 'AddConnectorAuthTypeEnumValues1781650000000';

  private readonly authTypeValues = [
    'AIRTABLE_PAT',
    'AIRTABLE_OAUTH2',
    'NOTION_INTERNAL',
    'NOTION_OAUTH2',
    'JIRA_API_TOKEN',
    'JIRA_OAUTH2',
    'SHOPIFY_ACCESS_TOKEN',
    'SHOPIFY_OAUTH2',
    'INTERCOM_ACCESS_TOKEN',
    'INTERCOM_OAUTH2',
    'LINEAR_API_KEY',
    'LINEAR_OAUTH2',
    'REDIS_CONNECTION',
    'RABBITMQ_USERPASS',
  ];

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const val of this.authTypeValues) {
      await queryRunner.query(
        `ALTER TYPE connectors_authtype_enum ADD VALUE IF NOT EXISTS '${val}'`,
      );
    }
    await queryRunner.query(
      `ALTER TYPE connectors_category_enum ADD VALUE IF NOT EXISTS 'SUPPORT'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Postgres does not support removing enum values; no-op.
  }
}
