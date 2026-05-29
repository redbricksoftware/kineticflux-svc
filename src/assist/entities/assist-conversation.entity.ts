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

  @CreateDateColumn({ type: 'timestamp with time zone' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamp with time zone' }) updatedAt!: Date;

  @OneToMany(() => AssistMessage, (m) => m.conversation)
  messages!: AssistMessage[];
}
