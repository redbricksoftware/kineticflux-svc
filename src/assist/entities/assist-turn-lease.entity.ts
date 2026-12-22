import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * The turn that is running, for a flow or for a conversation of the organization's assistant.
 * The row is there while the turn runs. In Postgres, so that a save can check it in its own
 * transaction: a turn whose lease was taken over can then never write its old graph.
 */
@Entity('assist_turn_leases')
export class AssistTurnLease {
  @PrimaryColumn({ type: 'uuid' }) organizationId!: string;
  /** A flow id, or the id of an organization conversation. */
  @PrimaryColumn({ type: 'uuid' }) subjectId!: string;
  /** Made anew for each turn. */
  @Column({ type: 'uuid' }) holder!: string;
  /** Renewed while the turn runs. After it another turn may take over. */
  @Column({ type: 'timestamp with time zone' }) expiresAt!: Date;
}
