import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddOutboundWebhookFields1748131300000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE webhook_deliveries ADD COLUMN direction varchar(10) NOT NULL DEFAULT 'inbound'`);
    await queryRunner.query(`ALTER TABLE flows ADD COLUMN webhook_url text`);
    await queryRunner.query(`ALTER TABLE flows ADD COLUMN webhook_secret_ref_id uuid REFERENCES secret_refs("secretRefId") ON DELETE SET NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE flows DROP COLUMN webhook_secret_ref_id`);
    await queryRunner.query(`ALTER TABLE flows DROP COLUMN webhook_url`);
    await queryRunner.query(`ALTER TABLE webhook_deliveries DROP COLUMN direction`);
  }
}
