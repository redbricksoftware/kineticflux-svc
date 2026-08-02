import { Column, CreateDateColumn, Entity, Index, Unique } from 'typeorm';
import { PrimaryUuidV7Column } from '@kineticflux/shared-dto';

/**
 * SVC-BUG-111: the delivery CLAIM that makes billing-event fan-out idempotent.
 *
 * `POST /internal/notifications/billing-event` (token-svc → svc) is retried:
 * token-svc's `CreditAlertDeliveryService` runs with `attempts: 6` and stamps
 * `delivered_at` only AFTER the call returns, and the Task-16 reconcile sweep
 * re-enqueues any row still carrying a NULL `delivered_at`. Each retry is re-signed
 * with a fresh HMAC nonce, so the nonce replay guard (which only blocks
 * byte-identical requests) never fires. Every retry therefore created a second
 * in-app row and sent a second SES email for the same logical event.
 *
 * One row is claimed per (organizationId, eventKey, recipientKey) — the unique
 * constraint IS the arbiter, so two concurrent deliveries cannot both win. See
 * `NotificationService.claimBillingEventDelivery` for the ON CONFLICT semantics
 * and the staleness window that keeps a legitimately-repeated alert deliverable.
 *
 * This table is svc-local on purpose: the ideal fix is a producer-supplied
 * `eventId` on `BillingEventDTO` (shared-dto) stamped by token-svc, which would
 * make `eventKey` an exact identity instead of a content hash. `deriveEventKey`
 * already prefers such an id when the producer supplies one through `data`, so
 * that cross-repo half can land later without touching this schema.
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
