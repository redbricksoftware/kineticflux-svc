import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddTriggerPollingSecretRefId1779600000000 implements MigrationInterface {
  name = 'AddTriggerPollingSecretRefId1779600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "triggers" ADD COLUMN "pollingSecretRefId" uuid NULL`);
    await queryRunner.query(`
      ALTER TABLE "triggers"
      ADD CONSTRAINT "FK_triggers_polling_secret_ref"
      FOREIGN KEY ("pollingSecretRefId")
      REFERENCES "secret_refs"("secretRefId")
      ON DELETE SET NULL ON UPDATE NO ACTION
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "triggers" DROP CONSTRAINT "FK_triggers_polling_secret_ref"`);
    await queryRunner.query(`ALTER TABLE "triggers" DROP COLUMN "pollingSecretRefId"`);
  }
}
