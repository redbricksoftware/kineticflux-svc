import { Column, CreateDateColumn, Entity, Index, OneToMany, UpdateDateColumn } from 'typeorm';
import { PrimaryUuidV7Column } from '@kineticflux/shared-dto';
import { AssistConversationKindENUM } from '@kineticflux/shared-dto/enums/assistConversationKind.enum';
import { AssistMessage } from './assist-message.entity.js';

@Entity('assist_conversations')
@Index('assist_conversations_active_per_flow', ['organizationId', 'flowId'], {
  unique: true,
  where: '"flowId" IS NOT NULL AND archived = false',
})
@Index('assist_conversations_active_org_per_user', ['organizationId', 'ownerUserId'], {
  unique: true,
  where: "kind = 'ORG' AND archived = false",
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
