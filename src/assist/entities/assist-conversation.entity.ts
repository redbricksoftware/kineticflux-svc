import { Column, CreateDateColumn, Entity, Index, OneToMany, UpdateDateColumn } from 'typeorm';
import { PrimaryUuidV7Column } from '@kineticflux/shared-dto';
import { AssistMessage } from './assist-message.entity.js';

@Entity('assist_conversations')
@Index('assist_conversations_active_per_flow', ['organizationId', 'flowId'], { unique: true, where: 'archived = false' })
export class AssistConversation {
  @PrimaryUuidV7Column() id!: string;

  @Column({ type: 'uuid' }) organizationId!: string;
  @Column({ type: 'uuid' }) flowId!: string;
  @Column({ type: 'uuid' }) createdByUserId!: string;

  @Column({ type: 'boolean', default: false }) greeted!: boolean;
  @Column({ type: 'boolean', default: false }) archived!: boolean;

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
