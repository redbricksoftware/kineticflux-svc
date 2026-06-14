import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * O4 — org-level Assist surface: add kind discriminator column + ownerUserId,
 * make flowId nullable, and swap the single partial index for two targeted
 * partial indexes (one per conversation kind).
 */
export class AssistConversationKindDiscriminator1780235890000 implements MigrationInterface {
  name = 'AssistConversationKindDiscriminator1780235890000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "assist_conversations" ADD COLUMN "kind" varchar NOT NULL DEFAULT 'FLOW'`,
    );
    await queryRunner.query(
      `ALTER TABLE "assist_conversations" ADD COLUMN "ownerUserId" uuid`,
    );
    await queryRunner.query(
      `ALTER TABLE "assist_conversations" ALTER COLUMN "flowId" DROP NOT NULL`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "assist_conversations_active_per_flow"`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "assist_conversations_active_per_flow" ON "assist_conversations" ("organizationId","flowId") WHERE "flowId" IS NOT NULL AND archived = false`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "assist_conversations_active_org_per_user" ON "assist_conversations" ("organizationId","ownerUserId") WHERE kind = 'ORG' AND archived = false`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "assist_conversations_active_org_per_user"`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "assist_conversations_active_per_flow"`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "assist_conversations_active_per_flow" ON "assist_conversations" ("organizationId","flowId") WHERE archived = false`,
    );
    await queryRunner.query(
      `ALTER TABLE "assist_conversations" ALTER COLUMN "flowId" SET NOT NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "assist_conversations" DROP COLUMN "ownerUserId"`,
    );
    await queryRunner.query(
      `ALTER TABLE "assist_conversations" DROP COLUMN "kind"`,
    );
  }
}
