import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddPasswordResetColumnsToUsers1777771325306 implements MigrationInterface {
  name = 'AddPasswordResetColumnsToUsers1777771325306';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "Users" ADD "passwordResetCodeHash" text`,
    );
    await queryRunner.query(
      `ALTER TABLE "Users" ADD "passwordResetCodeExpiresAt" TIMESTAMP`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "Users" DROP COLUMN "passwordResetCodeExpiresAt"`,
    );
    await queryRunner.query(
      `ALTER TABLE "Users" DROP COLUMN "passwordResetCodeHash"`,
    );
  }
}
