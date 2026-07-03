import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * DTO-ARCH-007: assist_org_configs.provider, assist_platform_configs.provider,
 * and assist_user_configs.provider all carry the same TS enum
 * (AssistProviderENUM) but each minted its own per-table Postgres enum type
 * (assist_org_configs_provider_enum, assist_platform_configs_provider_enum,
 * assist_user_configs_provider_enum — all three currently hold the identical
 * value set ('ANTHROPIC', 'OLLAMA'), verified against the InitialSchema
 * baseline and the AddAssistUserConfig migration before writing this). Every
 * future provider addition would otherwise need three coordinated
 * `ALTER TYPE ... ADD VALUE` statements, silently drifting if one is missed —
 * the same class of bug the M3 fix (run_priority_tier_enum / assist_mode_enum)
 * already closed for Organization's enum columns.
 *
 * Hand-authored SURGICAL SQL (not migration:generate), following the pattern
 * Wave2DdlAlignment used for the same class of enum consolidation:
 *   - RENAME the org-config type into the new shared name (data-preserving,
 *     no column rewrite — the type already has the right values).
 *   - ALTER the other two columns onto the (now-shared) type via the
 *     standard Postgres enum-to-enum cast (`::text::newtype`), then drop
 *     their now-orphaned per-table types.
 *
 * No column DEFAULT exists on any of the three `provider` columns (verified
 * against InitialSchema + AddAssistUserConfig), so no DROP/SET DEFAULT dance
 * is needed (unlike Wave2DdlAlignment's webhook_direction_enum conversion).
 */
export class ConsolidateAssistProviderEnum1780235892000 implements MigrationInterface {
  name = 'ConsolidateAssistProviderEnum1780235892000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."assist_org_configs_provider_enum" RENAME TO "assist_provider_enum"`);

    await queryRunner.query(`ALTER TABLE "assist_platform_configs" ALTER COLUMN "provider" TYPE "public"."assist_provider_enum" USING "provider"::text::"public"."assist_provider_enum"`);
    await queryRunner.query(`DROP TYPE "public"."assist_platform_configs_provider_enum"`);

    await queryRunner.query(`ALTER TABLE "assist_user_configs" ALTER COLUMN "provider" TYPE "public"."assist_provider_enum" USING "provider"::text::"public"."assist_provider_enum"`);
    await queryRunner.query(`DROP TYPE "public"."assist_user_configs_provider_enum"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TYPE "public"."assist_user_configs_provider_enum" AS ENUM('ANTHROPIC', 'OLLAMA')`);
    await queryRunner.query(`ALTER TABLE "assist_user_configs" ALTER COLUMN "provider" TYPE "public"."assist_user_configs_provider_enum" USING "provider"::text::"public"."assist_user_configs_provider_enum"`);

    await queryRunner.query(`CREATE TYPE "public"."assist_platform_configs_provider_enum" AS ENUM('ANTHROPIC', 'OLLAMA')`);
    await queryRunner.query(`ALTER TABLE "assist_platform_configs" ALTER COLUMN "provider" TYPE "public"."assist_platform_configs_provider_enum" USING "provider"::text::"public"."assist_platform_configs_provider_enum"`);

    await queryRunner.query(`ALTER TYPE "public"."assist_provider_enum" RENAME TO "assist_org_configs_provider_enum"`);
  }
}
