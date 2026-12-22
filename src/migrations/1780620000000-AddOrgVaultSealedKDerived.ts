import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * RES-X-4 (K_derived sealed persistence) — `svc` half of Option 1 in
 * docs/superpowers/specs/2026-08-18-kderived-sealed-persistence-design.md.
 *
 * Adds four columns to `organization_vaults` so a cold pod can durably
 * self-unseal K_derived instead of requiring a human to re-run /verify-token
 * on every replica (spec §1.2(a) — a live multi-replica correctness bug,
 * ruling §8.2 "svc IS multi-replica at launch"):
 *
 *   sealedKDerived     — text, Vault Transit ciphertext ("vault:v1:...")
 *   sealedKekVersion   — integer, the kekVersion the blob unseals to
 *   sealTransitKeyName — text, "org-unseal-<orgId>" (a DEDICATED key, never
 *                        org-kek-<orgId> — see spec §5.1)
 *   autoUnsealEnabled  — boolean NOT NULL DEFAULT true (ruling §8.3)
 *
 * Plus KEK_AUTO_UNSEAL on the shared secret_access_logs_action_enum, so the
 * machine-driven unseal audits distinguishably from a human KEK_VERIFY
 * (spec §5.3 step 7).
 *
 * Zero-downtime by construction (spec §6 step 3): all four columns are
 * nullable-or-defaulted, so old pods (pre-deploy) ignore columns they don't
 * know about, and new pods treat `sealedKDerived IS NULL` as "not yet
 * sealed" and fall back to today's VAULT_LOCKED. No backfill job — every
 * path that already holds K_derived in RAM writes the blob opportunistically
 * (spec §5.5), so the fleet converges as orgs are touched.
 *
 * Every statement is idempotent (IF NOT EXISTS / ADD VALUE IF NOT EXISTS)
 * per processes/conventions/db-migrations.md. down() is a no-op for the enum
 * value (Postgres cannot remove enum values — same posture as every other
 * ADD VALUE migration in this tree) but DOES drop the four columns, since
 * unlike the enum value they are new objects this migration alone created.
 */
export class AddOrgVaultSealedKDerived1780620000000 implements MigrationInterface {
  name = 'AddOrgVaultSealedKDerived1780620000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."secret_access_logs_action_enum" ADD VALUE IF NOT EXISTS 'KEK_AUTO_UNSEAL'`);
    await queryRunner.query(`ALTER TABLE "organization_vaults" ADD COLUMN IF NOT EXISTS "sealedKDerived" text`);
    await queryRunner.query(`ALTER TABLE "organization_vaults" ADD COLUMN IF NOT EXISTS "sealedKekVersion" integer`);
    await queryRunner.query(`ALTER TABLE "organization_vaults" ADD COLUMN IF NOT EXISTS "sealTransitKeyName" text`);
    await queryRunner.query(`ALTER TABLE "organization_vaults" ADD COLUMN IF NOT EXISTS "autoUnsealEnabled" boolean DEFAULT true NOT NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Enum value removal is unsafe in Postgres — no-op (same posture as every
    // other ADD VALUE migration in this tree).
    await queryRunner.query(`ALTER TABLE "organization_vaults" DROP COLUMN IF EXISTS "autoUnsealEnabled"`);
    await queryRunner.query(`ALTER TABLE "organization_vaults" DROP COLUMN IF EXISTS "sealTransitKeyName"`);
    await queryRunner.query(`ALTER TABLE "organization_vaults" DROP COLUMN IF EXISTS "sealedKekVersion"`);
    await queryRunner.query(`ALTER TABLE "organization_vaults" DROP COLUMN IF EXISTS "sealedKDerived"`);
  }
}
