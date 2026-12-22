import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Why the product switched a trigger off, so that it may switch it on again
 * (see Trigger.disabledReason).
 *
 * NULL means "a person did", or "not known", which is right for every row that
 * exists. An older svc does not know the column and leaves it NULL.
 */
export class AddTriggersDisabledReason1781300000000 implements MigrationInterface {
  name = 'AddTriggersDisabledReason1781300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TYPE "trigger_disabled_reason_enum" AS ENUM('VERTEX_REMOVED', 'FLOW_DELETED')`);
    await queryRunner.query(`ALTER TABLE "triggers" ADD COLUMN "disabledReason" "trigger_disabled_reason_enum"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "triggers" DROP COLUMN "disabledReason"`);
    await queryRunner.query(`DROP TYPE "trigger_disabled_reason_enum"`);
  }
}
