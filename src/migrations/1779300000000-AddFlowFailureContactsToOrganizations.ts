import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddFlowFailureContactsToOrganizations1779300000000 implements MigrationInterface {
  name = 'AddFlowFailureContactsToOrganizations1779300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "organizations" ADD COLUMN "flowFailureContacts" text[] NOT NULL DEFAULT '{}'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "organizations" DROP COLUMN "flowFailureContacts"`);
  }
}
