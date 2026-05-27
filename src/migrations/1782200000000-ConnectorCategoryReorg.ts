import { MigrationInterface, QueryRunner } from 'typeorm';

export class ConnectorCategoryReorg1782200000000 implements MigrationInterface {
  name = 'ConnectorCategoryReorg1782200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // 1. Add new enum values
    await queryRunner.query(`ALTER TYPE "connectors_category_enum" ADD VALUE IF NOT EXISTS 'HRIS'`);
    await queryRunner.query(`ALTER TYPE "connectors_category_enum" ADD VALUE IF NOT EXISTS 'CRM_SALES'`);
    await queryRunner.query(`ALTER TYPE "connectors_category_enum" ADD VALUE IF NOT EXISTS 'ECOMMERCE'`);
    await queryRunner.query(`ALTER TYPE "connectors_category_enum" ADD VALUE IF NOT EXISTS 'PROJECT_MANAGEMENT'`);

    // 2. Rename HR_PAYROLL → HRIS
    await queryRunner.query(`UPDATE "connectors" SET "category" = 'HRIS' WHERE "category" = 'HR_PAYROLL'`);

    // 3. Move CRM/Sales connectors from OTHER → CRM_SALES
    await queryRunner.query(`
      UPDATE "connectors" SET "category" = 'CRM_SALES'
      WHERE "vendor" IN ('hubspot', 'pipedrive', 'salesforce', 'copper', 'zoho-crm', 'salesloft', 'outreach', 'clearbit', 'hunter')
    `);

    // 4. Move e-commerce connectors from OTHER → ECOMMERCE
    await queryRunner.query(`
      UPDATE "connectors" SET "category" = 'ECOMMERCE'
      WHERE "vendor" IN ('shopify', 'bigcommerce', 'woocommerce')
    `);

    // 5. Move project management connectors from OTHER → PROJECT_MANAGEMENT
    await queryRunner.query(`
      UPDATE "connectors" SET "category" = 'PROJECT_MANAGEMENT'
      WHERE "vendor" IN ('asana', 'trello', 'clickup', 'wrike', 'smartsheet', 'calendly')
    `);

    // 6. Expand FINANCE — move billing/subscription connectors from OTHER → FINANCE
    await queryRunner.query(`
      UPDATE "connectors" SET "category" = 'FINANCE'
      WHERE "vendor" IN ('chargebee', 'recurly', 'zuora', 'docusign')
    `);

    // 7. Move time-tracking connectors from OTHER → HRIS
    await queryRunner.query(`
      UPDATE "connectors" SET "category" = 'HRIS'
      WHERE "vendor" IN ('toggl', 'harvest')
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Reverse the category reassignments
    await queryRunner.query(`UPDATE "connectors" SET "category" = 'OTHER' WHERE "category" = 'CRM_SALES'`);
    await queryRunner.query(`UPDATE "connectors" SET "category" = 'OTHER' WHERE "category" = 'ECOMMERCE'`);
    await queryRunner.query(`UPDATE "connectors" SET "category" = 'OTHER' WHERE "category" = 'PROJECT_MANAGEMENT'`);
    await queryRunner.query(`UPDATE "connectors" SET "category" = 'HR_PAYROLL' WHERE "category" = 'HRIS'`);
    await queryRunner.query(`UPDATE "connectors" SET "category" = 'OTHER' WHERE "vendor" IN ('chargebee', 'recurly', 'zuora', 'docusign')`);
    await queryRunner.query(`UPDATE "connectors" SET "category" = 'OTHER' WHERE "vendor" IN ('toggl', 'harvest')`);
    // Note: cannot remove enum values in Postgres without recreating the type
  }
}
