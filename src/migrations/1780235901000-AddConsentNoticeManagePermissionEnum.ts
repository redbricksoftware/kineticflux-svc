import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Consent notices: add 'CONSENT_NOTICE_MANAGE' to public.permission_enum.
 *
 * Task 1 added CONSENT_NOTICE_MANAGE to shared-dto PermissionENUM and Task 3
 * seeded it in RbacSeedService, but the Postgres permission_enum type (renamed
 * from permissions_permissionenum_enum by Wave2DdlAlignment) also needs the new
 * label or RbacSeedService.onApplicationBootstrap() throws on every app boot.
 *
 * ADD VALUE IF NOT EXISTS is a safe no-op on fresh + hand-patched DBs. Enum value
 * removal is unsafe in Postgres, so down() is intentionally a no-op.
 */
export class AddConsentNoticeManagePermissionEnum1780235901000 implements MigrationInterface {
  name = 'AddConsentNoticeManagePermissionEnum1780235901000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."permission_enum" ADD VALUE IF NOT EXISTS 'CONSENT_NOTICE_MANAGE'`);
  }

  public async down(): Promise<void> {
    // enum value removal is unsafe; no-op
  }
}
