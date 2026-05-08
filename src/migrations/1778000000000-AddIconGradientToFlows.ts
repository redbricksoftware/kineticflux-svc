import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddIconGradientToFlows1778000000000 implements MigrationInterface {
  name = 'AddIconGradientToFlows1778000000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "flows" ADD COLUMN "icon" text`);
    await q.query(`ALTER TABLE "flows" ADD COLUMN "gradient" text`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "flows" DROP COLUMN "gradient"`);
    await q.query(`ALTER TABLE "flows" DROP COLUMN "icon"`);
  }
}
