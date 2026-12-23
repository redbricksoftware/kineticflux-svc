import { Column, CreateDateColumn, Entity, Index, Unique } from 'typeorm';
import { PrimaryUuidV7Column } from '@kineticflux/shared-dto';
import { DroppedUsageSourceENUM } from '../enums/droppedUsageSource.enum.js';

/**
 * One billable LLM-usage record the runner could not emit for want of
 * provider/model (empty-string residue past the compile-time guard). Persisted
 * for per-run (run inspector) and per-org (platform-admin) reconciliation.
 * Spec: 2026-07-10-metering-silent-drop-observability.
 */
@Entity('dropped_llm_usage_records')
@Unique('uq_dropped_llm_usage_run_vertex_seq', ['flowRunId', 'vertexId', 'dropSeq'])
@Index('idx_dropped_llm_usage_org_occurred', ['organizationId', 'occurredAt'])
@Index('uq_dropped_llm_usage_reject_idem', ['idempotencyKey'], { unique: true, where: `"source" = 'TOKEN_SVC_REJECT'` })
export class DroppedLlmUsageRecord {
  @PrimaryUuidV7Column() id!: string;

  @Column({ type: 'uuid' }) organizationId!: string;
  @Column({ type: 'uuid' }) flowRunId!: string;
  @Column({ type: 'text' }) vertexId!: string;
  @Column({ type: 'text', nullable: true }) componentType!: string | null;
  @Column({ type: 'int', nullable: true }) dropSeq!: number | null;
  @Column({ type: 'text' }) reason!: string;

  @Column({ type: 'int' }) inputTokens!: number;
  @Column({ type: 'int' }) outputTokens!: number;
  @Column({ type: 'int', default: 0 }) cacheCreationTokens!: number;
  @Column({ type: 'int', default: 0 }) cacheReadTokens!: number;
  @Column({ type: 'numeric', nullable: true }) durationSec!: string | null;
  @Column({ type: 'int', nullable: true }) characterCount!: number | null;

  @Column({ type: 'timestamp with time zone' }) occurredAt!: Date;
  @CreateDateColumn({ type: 'timestamp with time zone' }) createdAt!: Date;

  @Column({ type: 'text', default: DroppedUsageSourceENUM.RUNNER_DROP })
  source!: DroppedUsageSourceENUM;

  /** The usage idempotencyKey for TOKEN_SVC_REJECT rows (dedup key); null for runner drops. */
  @Column({ type: 'text', nullable: true }) idempotencyKey!: string | null;

  /** The exact token-svc admin-usage body that was rejected — replay source of truth. */
  @Column({ type: 'jsonb', nullable: true }) submissionBody!: Record<string, unknown> | null;

  /** Set when a platform admin replays this reject row, or the sweep bills its key. */
  @Column({ type: 'timestamp with time zone', nullable: true }) resolvedAt!: Date | null;
  @Column({ type: 'text', nullable: true }) resolvedUsageEventId!: string | null;
}
