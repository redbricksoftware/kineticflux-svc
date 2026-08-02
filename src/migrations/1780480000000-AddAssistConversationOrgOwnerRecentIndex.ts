import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * SVC-PERF-045: index the ORG Assist history list.
 *
 * `AssistService.listOrgConversations` (the history pane) filters
 * `organizationId + ownerUserId + kind='ORG' + archived=false + deletedAt IS NULL`
 * and keyset-paginates on `(updatedAt DESC, id DESC)`. The only index on
 * `assist_conversations` was the partial unique `assist_conversations_active_per_flow`,
 * whose `"flowId" IS NOT NULL` predicate EXCLUDES every ORG row by construction
 * (ORG conversations carry a null flowId) — so every page of every user's history
 * seq-scanned the whole multi-tenant table.
 *
 * PARTIAL on the three constants the query pins, so the index only covers live,
 * unarchived ORG rows (FLOW rows and soft-deleted/archived history stay out of
 * it), and the column order puts the equality predicates first and the keyset
 * tuple last so Postgres can satisfy the ORDER BY with a backward index scan
 * rather than a sort.
 *
 * `deletedAt` is the entity's `@DeleteDateColumn`, so TypeORM appends
 * `"deletedAt" IS NULL` structurally to every query on this table — the
 * predicate is guaranteed to match, not merely likely to.
 *
 * Not `CONCURRENTLY`: this table is small and unpartitioned, and a plain
 * `CREATE INDEX` keeps the migration inside its transaction (pre-launch, no
 * production traffic to block).
 */
export class AddAssistConversationOrgOwnerRecentIndex1780480000000 implements MigrationInterface {
  name = 'AddAssistConversationOrgOwnerRecentIndex1780480000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "assist_conversations_org_owner_recent"
       ON "assist_conversations" ("organizationId", "ownerUserId", "updatedAt", "id")
       WHERE kind = 'ORG' AND archived = false AND "deletedAt" IS NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "assist_conversations_org_owner_recent"`);
  }
}
