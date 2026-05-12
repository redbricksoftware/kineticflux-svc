import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddPollingSecretKindEnum1779600000001 implements MigrationInterface {
  name = 'AddPollingSecretKindEnum1779600000001';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "secret_refs_kind_enum" ADD VALUE IF NOT EXISTS 'POLLING_SECRET'`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Postgres does not support removing enum values without recreating the type.
    // The down migration is a no-op; operators must handle enum cleanup manually if needed.
  }
}
