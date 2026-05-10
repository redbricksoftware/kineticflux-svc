import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddFlowFailureContactToFlows1779300000001 implements MigrationInterface {
  name = 'AddFlowFailureContactToFlows1779300000001';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "flows" ADD COLUMN "flowFailureContact" varchar(255) NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flows" DROP COLUMN "flowFailureContact"`);
  }
}
