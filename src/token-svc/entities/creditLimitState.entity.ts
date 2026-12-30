import { Column, Entity, PrimaryColumn } from 'typeorm';

/** What token-svc last said about the credit limits of an organization, for the time when it cannot be asked. */
@Entity('credit_limit_states')
export class CreditLimitState {
  @PrimaryColumn({ type: 'uuid' }) organizationId!: string;
  @Column({ type: 'boolean' }) limited!: boolean;
  @Column({ type: 'timestamp with time zone' }) changedAt!: Date;
}
