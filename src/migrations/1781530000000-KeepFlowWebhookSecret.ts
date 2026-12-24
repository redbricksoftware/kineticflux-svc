import { Logger } from '@nestjs/common';
import type { MigrationInterface, QueryRunner } from 'typeorm';

const NAME = 'flows_webhook_secret_ref_id_fkey';

/**
 * A secret with which a flow signs the messages about its runs cannot be deleted while the flow has it
 * (svc-122-05). Until now the deletion took it from the flow, and left the address: the next message
 * would have gone out unsigned.
 *
 * NO ACTION and not RESTRICT: one statement can delete both, in any order.
 */
export class KeepFlowWebhookSecret1781530000000 implements MigrationInterface {
  name = 'KeepFlowWebhookSecret1781530000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.replace(queryRunner, 'NO ACTION');
    const [{ n }] = (await queryRunner.query(`SELECT count(*)::int AS n FROM "flows" WHERE "webhookUrl" IS NOT NULL AND "webhookSecretRefId" IS NULL`)) as Array<{ n: number }>;
    new Logger('Migrations').log(`${n} flows have a webhook without a secret. They stay as they are: their messages are not signed.`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.replace(queryRunner, 'SET NULL');
  }

  /** The rows fit already, for the constraint that goes has checked them: NOT VALID and VALIDATE in one transaction would save no time. */
  private async replace(queryRunner: QueryRunner, onDelete: 'NO ACTION' | 'SET NULL'): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flows" DROP CONSTRAINT IF EXISTS "${NAME}", ADD CONSTRAINT "${NAME}" FOREIGN KEY ("webhookSecretRefId") REFERENCES "secret_refs" ("secretRefId") ON DELETE ${onDelete}`);
  }
}
