import { Column, CreateDateColumn, DeleteDateColumn, Entity, Index, OneToMany, UpdateDateColumn } from 'typeorm';
import { PrimaryUuidV7Column } from '@kineticflux/shared-dto';
import { AssistConversationKindENUM } from '@kineticflux/shared-dto/enums/assistConversationKind.enum';
import { AssistMessage } from './assist-message.entity.js';

@Entity('assist_conversations')
@Index('assist_conversations_active_per_flow', ['organizationId', 'flowId'], {
  unique: true,
  where: '"flowId" IS NOT NULL AND archived = false',
})
/**
 * SVC-PERF-045: the history pane's list query
 * (`AssistService.listOrgConversations`) filters on
 * organizationId + ownerUserId + kind='ORG' + archived=false + deletedAt IS NULL
 * and keyset-paginates on (updatedAt DESC, id DESC). The only other index here is
 * the partial unique above, whose `"flowId" IS NOT NULL` predicate EXCLUDES every
 * ORG row by definition (ORG conversations carry a null flowId) — so the list
 * seq-scanned a multi-tenant table on every page.
 *
 * Partial on the same three constants the query pins, so the index stays small (it
 * indexes only live, unarchived ORG rows) and Postgres can satisfy the ORDER BY
 * with a backward scan instead of a sort. Column order matches the predicate's
 * equality columns first, then the keyset tuple.
 */
@Index('assist_conversations_org_owner_recent', ['organizationId', 'ownerUserId', 'updatedAt', 'id'], {
  where: `kind = 'ORG' AND archived = false AND "deletedAt" IS NULL`,
})
export class AssistConversation {
  @PrimaryUuidV7Column() id!: string;

  @Column({ type: 'uuid' }) organizationId!: string;
  @Column({ type: 'varchar', default: AssistConversationKindENUM.FLOW })
  kind!: AssistConversationKindENUM;
  /** Set for FLOW conversations; null for ORG. */
  @Column({ type: 'uuid', nullable: true }) flowId!: string | null;
  /** Set for ORG conversations (the personal-thread owner); null for FLOW. */
  @Column({ type: 'uuid', nullable: true }) ownerUserId!: string | null;
  @Column({ type: 'uuid' }) createdByUserId!: string;

  @Column({ type: 'boolean', default: false }) greeted!: boolean;
  @Column({ type: 'boolean', default: false }) archived!: boolean;
  /** List label. Fallback (truncated first user message) set at creation for ORG rows; LLM title overwrites it. Null on legacy/FLOW rows. */
  @Column({ type: 'varchar', nullable: true }) title!: string | null;
  /**
   * Soft delete for ORG history. Deleted conversations never surface in any read path; rows
   * retained for cost/audit. SVC-BUG-184: a `@DeleteDateColumn` (not a plain `@Column`) so
   * TypeORM STRUCTURALLY excludes soft-deleted rows from every find/findOne/QueryBuilder —
   * a missed manual `deletedAt: IsNull()` can no longer re-surface a user's deleted history.
   * Same column shape (timestamptz nullable) so no migration is required; the existing manual
   * `deletedAt IS NULL` predicates remain as harmless belt-and-suspenders. A cost/audit read
   * that ever needs deleted rows must opt in with `.withDeleted()`.
   */
  @DeleteDateColumn({ type: 'timestamp with time zone' }) deletedAt!: Date | null;

  /** T3 rolling-compaction summary of all turns folded in so far (null until first compaction). */
  @Column({ type: 'text', nullable: true }) summary!: string | null;
  /** Boundary: messages at/before this id are represented by `summary`; later messages are verbatim. Soft pointer, not a FK. */
  @Column({ type: 'uuid', nullable: true }) summarizedThroughMessageId!: string | null;
  /** When the summary was last regenerated (diagnostics). */
  @Column({ type: 'timestamp with time zone', nullable: true }) summaryUpdatedAt!: Date | null;

  @CreateDateColumn({ type: 'timestamp with time zone' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamp with time zone' }) updatedAt!: Date;

  @OneToMany(() => AssistMessage, (m) => m.conversation)
  messages!: AssistMessage[];
}
