import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';

/**
 * Stores the per-org HMAC secrets and token-svc registration metadata needed
 * for webhook ingress.
 *
 * One row per svc Organization. Created (or upserted) by
 * TokenSvcProvisioningService when a new org is saved.
 *
 * The two webhook secrets are 32-byte random values encoded as lowercase hex.
 * They are write-only from the user's perspective: token-svc uses them to
 * sign outbound webhooks, and svc loads them at webhook-receive time to verify
 * the HMAC header.
 */
@Entity('token_webhook_configs')
export class TokenWebhookConfig {
  /** Matches svc's organizations.organizationId. One-to-one. */
  @PrimaryColumn({ type: 'uuid' })
  organizationId!: string;

  /**
   * The UUID that token-svc assigned when we called
   * PUT /v1/admin/organizations/:id/webhooks. Null if provisioning has not
   * completed yet (e.g., token-svc was unreachable at org-creation time).
   */
  @Column({ type: 'uuid', nullable: true })
  tokenSvcOrgId!: string | null;

  /**
   * 64-char lowercase hex secret used to verify
   * `X-Token-Signature: sha256=<hex>` on alert webhooks.
   */
  @Column({ type: 'text' })
  alertWebhookSecret!: string;

  /**
   * 64-char lowercase hex secret used to verify billing webhooks.
   */
  @Column({ type: 'text' })
  billingWebhookSecret!: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
