import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddOllamaProvider1777948000000 implements MigrationInterface {
  name = 'AddOllamaProvider1777948000000';

  async up(qr: QueryRunner): Promise<void> {
    // ADD VALUE is non-transactional but IF NOT EXISTS makes it idempotent.
    await qr.query(`ALTER TYPE "assist_provider_enum" ADD VALUE IF NOT EXISTS 'OLLAMA'`);
    await qr.query(`ALTER TABLE "assist_platform_configs" ADD COLUMN IF NOT EXISTS "baseUrl" text NULL`);
    await qr.query(`ALTER TABLE "assist_org_configs" ADD COLUMN IF NOT EXISTS "baseUrl" text NULL`);
  }

  async down(qr: QueryRunner): Promise<void> {
    await qr.query(`ALTER TABLE "assist_org_configs" DROP COLUMN IF EXISTS "baseUrl"`);
    await qr.query(`ALTER TABLE "assist_platform_configs" DROP COLUMN IF EXISTS "baseUrl"`);
    // PostgreSQL does not support removing enum values; OLLAMA remains in the type.
  }
}
