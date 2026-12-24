import { Logger } from '@nestjs/common';
import type { MigrationInterface, QueryRunner } from 'typeorm';
import type { RepeatableMigration } from '../db/runMigrations.js';
import { CONVERSATION_OWNERS } from './1781490000000-AddConversationsOwnerForeignKeys.js';

const BATCH = 1_000;

/**
 * Deletes the conversations, and with them their messages, whose flow or organization
 * was deleted for good (svc-066-04, D119), and lets Postgres confirm that none is left.
 * A flow in the bin still has its row, so its conversations stay.
 *
 * It walks through the table in small steps without a transaction, so that no lock is
 * held for long. When it is stopped, the next run deletes the rest.
 */
export class DeleteOrphanedConversations1781510000000 implements MigrationInterface, RepeatableMigration {
  name = 'DeleteOrphanedConversations1781510000000';
  transaction = false;
  /** It builds no index. */
  repeatable = { rebuilds: /(?!)/ };

  public async up(queryRunner: QueryRunner): Promise<void> {
    let deleted = 0;
    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const [step] = (await queryRunner.query(
        `WITH step AS MATERIALIZED (
           SELECT "conversationId", "flowId", "organizationId" FROM "conversations"
           WHERE "conversationId" > $1 ORDER BY "conversationId" LIMIT ${BATCH}
         ), gone AS (
           DELETE FROM "conversations" c USING step s
           WHERE c."conversationId" = s."conversationId"
             AND (NOT EXISTS (SELECT 1 FROM "flows" f WHERE f."flowId" = s."flowId")
               OR NOT EXISTS (SELECT 1 FROM "organizations" o WHERE o."organizationId" = s."organizationId"))
           RETURNING 1
         )
         SELECT (SELECT "conversationId" FROM step ORDER BY "conversationId" DESC LIMIT 1) AS last, (SELECT count(*)::int FROM gone) AS n`,
        [after],
      )) as Array<{ last: string | null; n: number }>;
      if (step.last === null) break;
      after = step.last;
      deleted += step.n;
    }
    new Logger('Migrations').log(`Deleted ${deleted} conversations whose flow or organization no longer exists.`);
    for (const name of Object.keys(CONVERSATION_OWNERS)) await queryRunner.query(`ALTER TABLE "conversations" VALIDATE CONSTRAINT "${name}"`);
  }

  /** The deleted conversations cannot be brought back. The confirmed constraints go with the migration before this one. */
  public async down(): Promise<void> {}
}
