import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddExternalOrgIdToOrganization1779900000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "externalOrgId" varchar(128) NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "organizations" DROP COLUMN IF EXISTS "externalOrgId"`);
  }
}
