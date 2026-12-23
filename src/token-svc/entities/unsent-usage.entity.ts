import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from 'typeorm';
import type { PostAdminUsageWithHoldsDTO } from '../dto/index.js';

/** What a usage event needs for token-svc to know it again. */
export type KeyedUsage = PostAdminUsageWithHoldsDTO & { idempotencyKey: string };

/**
 * Usage of the assistant and of the diagnosis that token-svc has not taken yet. The row is
 * written before the post and goes away only when token-svc has the event. (D105)
 */
@Entity('unsent_usage')
@Index('idx_unsent_usage_next_attempt', ['nextAttemptAt'])
export class UnsentUsage {
  /** Without a foreign key: what an organization used is charged also after it is gone here. */
  @PrimaryColumn({ type: 'uuid' }) organizationId!: string;
  @PrimaryColumn({ type: 'text' }) idempotencyKey!: string;
  @Column({ type: 'text' }) vendor!: string;
  @Column({ type: 'text' }) model!: string;
  /** The body of the post: numbers and ids, never text of a conversation. */
  @Column({ type: 'jsonb' }) body!: KeyedUsage;
  @Column({ type: 'int', default: 0 }) attempts!: number;
  /** While somebody is sending it, the time at which another may. */
  @Column({ type: 'timestamp with time zone' }) nextAttemptAt!: Date;
  /** The class of the error, see `classifyMeteringError`. */
  @Column({ type: 'text', nullable: true }) lastFailure!: string | null;
  @CreateDateColumn({ type: 'timestamp with time zone' }) createdAt!: Date;
}
