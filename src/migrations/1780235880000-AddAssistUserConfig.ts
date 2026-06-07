import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddAssistUserConfig1780235880000 implements MigrationInterface {
  name = 'AddAssistUserConfig1780235880000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TYPE "public"."assist_user_configs_provider_enum" AS ENUM ('ANTHROPIC', 'OLLAMA')`);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "assist_user_configs" (
        "id" uuid NOT NULL DEFAULT uuidv7(),
        "organizationId" uuid NOT NULL,
        "userId" uuid NOT NULL,
        "provider" "public"."assist_user_configs_provider_enum" NOT NULL,
        "modelId" text NOT NULL,
        "apiKeySecretRefId" uuid,
        "baseUrl" text,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "pk_assist_user_configs" PRIMARY KEY ("id"),
        CONSTRAINT "uq_assist_user_config_org_user" UNIQUE ("organizationId", "userId")
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "assist_user_configs"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "public"."assist_user_configs_provider_enum"`);
  }
}
