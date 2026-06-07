import { Column, CreateDateColumn, Entity, JoinColumn, ManyToOne, PrimaryColumn, UpdateDateColumn, type Relation } from 'typeorm';
import type { FlowGraph } from '@kineticflux/shared-dto';
import { AssistConversation } from './assist-conversation.entity.js';

/**
 * Single-slot per-conversation undo snapshot (T2). The PRIMARY KEY is the
 * conversation id (1:1) so each mutating turn upserts the same row — only the
 * latest mutating turn is ever undoable. A real PrimaryColumn satisfies the
 * upsert conflictPaths real-column rule and avoids an id-overwrite-on-upsert
 * hazard a separate generated id would create.
 */
@Entity('assist_undo_snapshots')
export class AssistUndoSnapshot {
  @PrimaryColumn({ type: 'uuid' }) conversationId!: string;

  @Column({ type: 'uuid' }) organizationId!: string;
  @Column({ type: 'uuid' }) flowId!: string;
  /** Assistant message whose turn produced these mutations — anchors the UI affordance. */
  @Column({ type: 'uuid' }) messageId!: string;

  /** The flow graph as loaded at the start of the turn, BEFORE its mutations. The revert target. */
  @Column({ type: 'jsonb' }) preGraph!: FlowGraph;
  /** Stable hash of the POST-turn graph — used to detect a hand-edit since (undo then hidden). */
  @Column({ type: 'text' }) postGraphHash!: string;

  @CreateDateColumn({ type: 'timestamp with time zone' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamp with time zone' }) updatedAt!: Date;

  @ManyToOne(() => AssistConversation, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'conversationId' })
  conversation!: Relation<AssistConversation>;
}
