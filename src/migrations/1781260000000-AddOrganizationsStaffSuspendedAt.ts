import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Marks a suspension made by platform staff, which only staff may lift (ruling
 * D33, svc-903-02). See OrganizationService.update.
 *
 * Nothing recorded who suspended an organization until now, so every one that is
 * suspended today counts as suspended by staff.
 */
export class AddOrganizationsStaffSuspendedAt1781260000000 implements MigrationInterface {
  name = 'AddOrganizationsStaffSuspendedAt1781260000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "organizations" ADD COLUMN "staffSuspendedAt" timestamptz`);
    await queryRunner.query(`UPDATE "organizations" SET "staffSuspendedAt" = now() WHERE "isActive" = false`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "organizations" DROP COLUMN "staffSuspendedAt"`);
  }
}
