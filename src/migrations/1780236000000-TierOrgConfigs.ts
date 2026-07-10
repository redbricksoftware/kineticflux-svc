import { MigrationInterface, QueryRunner } from 'typeorm';

export class TierOrgConfigs1780236000000 implements MigrationInterface {
  name = 'TierOrgConfigs1780236000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "tier_org_configs" (
        "organizationId" uuid NOT NULL REFERENCES "organizations"("organizationId") ON DELETE CASCADE,
        "provider_allowlist" text[] NOT NULL DEFAULT '{}',
        "model_disclosure" boolean NOT NULL DEFAULT false,
        "updatedByUserId" uuid,
        "modifiedByUserId" uuid REFERENCES "users"("userId"),
        "deletedDate" TIMESTAMP WITH TIME ZONE,
        "createdDate" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updatedDate" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "pk_tier_org_configs" PRIMARY KEY ("organizationId")
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "tier_org_configs"`);
  }
}
