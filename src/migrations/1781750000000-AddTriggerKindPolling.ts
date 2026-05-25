import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddTriggerKindPolling1781750000000 implements MigrationInterface {
  name = 'AddTriggerKindPolling1781750000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE triggers_kind_enum ADD VALUE IF NOT EXISTS 'POLLING'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Postgres does not support removing enum values; no-op.
  }
}
