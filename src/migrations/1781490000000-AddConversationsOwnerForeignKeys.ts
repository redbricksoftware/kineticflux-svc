import type { MigrationInterface, QueryRunner } from 'typeorm';
import type { RepeatableMigration } from '../db/runMigrations.js';

const FLOW_INDEX = 'ix_conversations_flow';
/** Constraint → the column, and the table that it names a row of. */
export const CONVERSATION_OWNERS = {
  fk_conversations_flow: ['flowId', 'flows'],
  fk_conversations_organization: ['organizationId', 'organizations'],
} as const;

/**
 * A conversation goes with its flow and its organization (svc-066-04): until now the
 * texts of a chat stayed when the flow was deleted for good.
 *
 * NOT VALID: what is there is neither looked at nor touched. The rows whose flow or
 * organization is gone already are deleted by DeleteOrphanedConversations1781510000000.
 *
 * The index is for the deletion of a flow, which looks for its conversations. For an
 * organization there is ix_conversations_org_session, and for the messages
 * ix_conversation_messages_convo_seq.
 */
export class AddConversationsOwnerForeignKeys1781490000000 implements MigrationInterface, RepeatableMigration {
  name = 'AddConversationsOwnerForeignKeys1781490000000';
  // For the index: chats go on meanwhile.
  transaction = false;
  repeatable = { rebuilds: new RegExp(`^${FLOW_INDEX}$`) };

  public async up(queryRunner: QueryRunner): Promise<void> {
    const [state] = (await queryRunner.query(`SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass($1)`, [`"${FLOW_INDEX}"`])) as Array<{ valid: boolean }>;
    if (state?.valid === false) await queryRunner.query(`DROP INDEX CONCURRENTLY "${FLOW_INDEX}"`);
    await queryRunner.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS "${FLOW_INDEX}" ON "conversations" ("flowId")`);
    for (const [name, [column, table]] of Object.entries(CONVERSATION_OWNERS)) {
      const known = (await queryRunner.query(`SELECT 1 FROM pg_constraint WHERE conname = $1 AND conrelid = '"conversations"'::regclass`, [name])) as unknown[];
      if (known.length > 0) continue;
      await queryRunner.query(`ALTER TABLE "conversations" ADD CONSTRAINT "${name}" FOREIGN KEY ("${column}") REFERENCES "${table}" ("${column}") ON DELETE CASCADE NOT VALID`);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const name of Object.keys(CONVERSATION_OWNERS)) await queryRunner.query(`ALTER TABLE "conversations" DROP CONSTRAINT IF EXISTS "${name}"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "${FLOW_INDEX}"`);
  }
}
