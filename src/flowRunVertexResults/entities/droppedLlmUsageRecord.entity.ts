import { Column, CreateDateColumn, Entity, Index, Unique } from 'typeorm';
import { PrimaryUuidV7Column } from '@kineticflux/shared-dto';

/**
 * One billable LLM-usage record the runner could not emit for want of
 * provider/model (empty-string residue past the compile-time guard). Persisted
 * for per-run (run inspector) and per-org (platform-admin) reconciliation.
 * Spec: 2026-07-10-metering-silent-drop-observability.
 */
@Entity('dropped_llm_usage_records')
@Unique('uq_dropped_llm_usage_run_vertex_seq', ['flowRunId', 'vertexId', 'dropSeq'])
@Index('idx_dropped_llm_usage_org_occurred', ['organizationId', 'occurredAt'])
export class DroppedLlmUsageRecord {
  @PrimaryUuidV7Column() id!: string;

  @Column({ type: 'uuid' }) organizationId!: string;
  @Column({ type: 'uuid' }) flowRunId!: string;
  @Column({ type: 'text' }) vertexId!: string;
  @Column({ type: 'text' }) componentType!: string;
  @Column({ type: 'int' }) dropSeq!: number;
  @Column({ type: 'text' }) reason!: string;

  @Column({ type: 'int' }) inputTokens!: number;
  @Column({ type: 'int' }) outputTokens!: number;
  @Column({ type: 'int', default: 0 }) cacheCreationTokens!: number;
  @Column({ type: 'int', default: 0 }) cacheReadTokens!: number;
  @Column({ type: 'numeric', nullable: true }) durationSec!: string | null;
  @Column({ type: 'int', nullable: true }) characterCount!: number | null;

  @Column({ type: 'timestamp with time zone' }) occurredAt!: Date;
  @CreateDateColumn({ type: 'timestamp with time zone' }) createdAt!: Date;
}
