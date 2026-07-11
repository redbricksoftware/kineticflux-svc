import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddCommunityTemplateScopeEnumValue1780235902000 implements MigrationInterface {
  name = 'AddCommunityTemplateScopeEnumValue1780235902000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."templates_scope_enum" ADD VALUE IF NOT EXISTS 'COMMUNITY'`);
  }

  public async down(): Promise<void> {
    // Removing an enum value is unsafe in Postgres — forward-only (same as AddConsentNoticeManagePermissionEnum).
  }
}
