import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * A finished run whose runtime token-svc has refused to count: unknown or inactive
 * organization, meter switched off, hard cap. The sweep waits longer after each refusal and
 * leaves the run alone after the last one. Deleting the row lets it try again.
 */
@Entity('refused_flow_compute')
export class RefusedFlowCompute {
  @PrimaryColumn({ type: 'uuid' }) flowRunId!: string;
  @Column({ type: 'uuid' }) organizationId!: string;
  @Column({ type: 'int', default: 1 }) refusals!: number;
  @Column({ type: 'text' }) lastRefusal!: string;
  /** Null: given up. */
  @Column({ type: 'timestamp with time zone', nullable: true }) nextAttemptAt!: Date | null;
}
