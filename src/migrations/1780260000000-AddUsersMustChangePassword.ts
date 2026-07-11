import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * PL-1: admin-created users carry a temporary password and must change it on
 * first sign-in. Default false so every existing row is unaffected; the flag
 * is only ever set true by AdminUserService.create().
 */
export class AddUsersMustChangePassword1780260000000 implements MigrationInterface {
  name = 'AddUsersMustChangePassword1780260000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" ADD "mustChangePassword" boolean NOT NULL DEFAULT false`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "mustChangePassword"`);
  }
}
