import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds every PermissionENUM value referenced by RbacSeedService that was
 * missing from the Postgres public.permission_enum type, discovered by
 * community-templates Task 10's e2e suite (community-templates.e2e-spec.ts)
 * failing to boot AppModule at all — NOT a community-templates bug.
 *
 * Root cause: two unrelated feature batches added PermissionENUM values to
 * shared-dto and seeded them in RbacSeedService.GRANT_MATRIX/PERMISSIONS_LIST
 * without a matching forward migration for the Postgres enum type, so
 * RbacSeedService.onApplicationBootstrap() throws `invalid input value for
 * enum permission_enum: "<X>"` on every fresh AppModule boot:
 *   - FLUX_PRICING_CONFIGURE / FLUX_PRICING_VIEW (commit ef2715a2, "feat(credit):
 *     proxy token-svc credit endpoints...+FLUX_PRICING perms seed")
 *   - TIER_CONFIGURE / TIER_VIEW / TIER_MODEL_DISCLOSE / PROVIDER_ALLOWLIST_MANAGE
 *     ("Tier routing — Task 6" capability-tiers work)
 * Confirmed missing on origin/main too (as of 2026-07-10), not just this
 * branch — this is pre-existing cross-branch infrastructure debt.
 *
 * Mirrors the identical precedent fix for the same class of gap:
 * AddConsentNoticeManagePermissionEnum1780235901000 (Task 3, "ALTER
 * permission_enum ADD CONSENT_NOTICE_MANAGE — Task 3 enum gap surfaced by e2e
 * app boot"). ADD VALUE IF NOT EXISTS is a safe no-op on fresh + hand-patched
 * DBs. Enum value removal is unsafe in Postgres, so down() is intentionally a
 * no-op.
 */
export class AddMissingPermissionEnumValues1780235905000 implements MigrationInterface {
  name = 'AddMissingPermissionEnumValues1780235905000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const values = ['FLUX_PRICING_CONFIGURE', 'FLUX_PRICING_VIEW', 'TIER_CONFIGURE', 'TIER_VIEW', 'TIER_MODEL_DISCLOSE', 'PROVIDER_ALLOWLIST_MANAGE'];
    for (const value of values) {
      await queryRunner.query(`ALTER TYPE "public"."permission_enum" ADD VALUE IF NOT EXISTS '${value}'`);
    }
  }

  public async down(): Promise<void> {
    // enum value removal is unsafe; no-op
  }
}
