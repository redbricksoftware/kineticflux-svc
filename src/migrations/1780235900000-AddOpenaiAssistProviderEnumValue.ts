import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Assist multi-provider Phase 2: add 'OPENAI' to the shared assist_provider_enum.
 *
 * All three assist config tables (assist_org_configs, assist_platform_configs,
 * assist_user_configs) share `public.assist_provider_enum` since
 * ConsolidateAssistProviderEnum1780235892000, so one ADD VALUE covers them all.
 * This enables org-level BYO OpenAI (a client org supplies its own OpenAI key on
 * the ORG_KEY config).
 *
 * ADD VALUE IF NOT EXISTS is a safe no-op on fresh DBs and hand-patched dev/test
 * DBs. Enum value removal is unsafe in Postgres, so down() is intentionally a no-op.
 */
export class AddOpenaiAssistProviderEnumValue1780235900000 implements MigrationInterface {
  name = 'AddOpenaiAssistProviderEnumValue1780235900000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."assist_provider_enum" ADD VALUE IF NOT EXISTS 'OPENAI'`);
  }

  public async down(): Promise<void> {
    // enum value removal is unsafe; no-op
  }
}
