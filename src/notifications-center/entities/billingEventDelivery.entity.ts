import { Column, CreateDateColumn, Entity, Index, Unique } from 'typeorm';
import { PrimaryUuidV7Column } from '@kineticflux/shared-dto';

/**
 * SVC-BUG-111: the delivery CLAIM that makes billing-event fan-out idempotent.
 *
 * token-svc repeats a webhook until it is confirmed, each time with a new signature, and
 * svc can stop between telling people and writing the alert that marks the event as done.
 *
 * One row is claimed per (organizationId, eventKey, recipientKey) — the unique
 * constraint IS the arbiter, so two concurrent deliveries cannot both win. See
 * `NotificationService.claimBillingEventDelivery` for the ON CONFLICT semantics
 * and the staleness window that keeps a legitimately-repeated alert deliverable.
 * `eventKey` is the id of the event, or a hash of its content (`deriveBillingEventKey`).
 */
@Entity('billing_event_deliveries')
@Unique('uq_billing_event_delivery', ['organizationId', 'eventKey', 'recipientKey'])
@Index('idx_billing_event_delivery_claimed_at', ['claimedAt'])
export class BillingEventDelivery {
  @PrimaryUuidV7Column() id!: string;

  @Column({ type: 'uuid' }) organizationId!: string;

  /**
   * Identity of the logical billing event: `id:<producerEventId>` when the
   * producer supplied one, else `sha256:<hash of the event's content>`.
   */
  @Column({ type: 'text' }) eventKey!: string;

  /**
   * Identity of ONE delivery target: a recipient's `userId` (which covers both
   * that user's in-app row and their preference-gated email — they are one
   * logical delivery), or `email:<address>` for an explicit `emailRecipients`
   * address that has no associated user.
   */
  @Column({ type: 'text' }) recipientKey!: string;

  /** When this (event, recipient) pair was last actually delivered. */
  @Column({ type: 'timestamp with time zone' }) claimedAt!: Date;

  /** How many times the claim has been (re)issued — a duplicate-pressure signal for ops. */
  @Column({ type: 'int', default: 1 }) deliveryCount!: number;

  @CreateDateColumn({ type: 'timestamp with time zone' }) createdAt!: Date;
}
