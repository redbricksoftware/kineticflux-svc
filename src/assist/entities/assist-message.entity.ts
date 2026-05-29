import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, type Relation } from 'typeorm';
import { AssistMessageRoleENUM, AssistMessageBlock, PrimaryUuidV7Column } from '@kineticflux/shared-dto';
import { AssistConversation } from './assist-conversation.entity.js';

@Entity('assist_messages')
@Index('assist_messages_by_conversation', ['conversationId', 'createdAt'])
export class AssistMessage {
  @PrimaryUuidV7Column() id!: string;

  @Column({ type: 'uuid' }) conversationId!: string;
  @Column({ type: 'uuid' }) organizationId!: string;

  @Column({ type: 'enum', enum: AssistMessageRoleENUM, enumName: 'assist_message_role' })
  role!: AssistMessageRoleENUM;

  @Column({ type: 'jsonb' }) blocks!: AssistMessageBlock[];

  @Column({ type: 'integer', nullable: true }) inputTokens!: number | null;
  @Column({ type: 'integer', nullable: true }) outputTokens!: number | null;
  @Column({ type: 'integer', nullable: true }) cacheCreationTokens!: number | null;
  @Column({ type: 'integer', nullable: true }) cacheReadTokens!: number | null;
  @Column({ type: 'numeric', precision: 12, scale: 6, nullable: true }) costUsd!: string | null;
  @Column({ type: 'text', nullable: true }) modelId!: string | null;

  @CreateDateColumn({ type: 'timestamp with time zone' }) createdAt!: Date;

  @ManyToOne(() => AssistConversation, (c) => c.messages, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'conversationId' })
  conversation!: Relation<AssistConversation>;
}
