import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddFlowDescription1777846252589 implements MigrationInterface {
  name = 'AddFlowDescription1777846252589';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "Flows" ADD COLUMN "description" text`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "Flows" DROP COLUMN "description"`);
  }
}
