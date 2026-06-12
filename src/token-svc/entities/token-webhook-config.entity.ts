import { Column, CreateDateColumn, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/**
 * Stores the per-org HMAC secrets and token-svc registration metadata needed
 * for webhook ingress.
 *
 * One row per svc Organization. Created (or upserted) by
 * TokenSvcProvisioningService when a new org is saved.
 *
 * svc-20-F3: webhook signing secrets are stored in Vault via SecretRefs
 * (migration 1780235887000).  The legacy plaintext columns were dropped by
 * migration 1780235888000.  Secrets MUST be resolved via SecretRefService
 * using `alertWebhookSecretRefId` / `billingWebhookSecretRefId`.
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
   * SecretRef ID for the alert webhook HMAC secret (vault-backed).
   * Null if provisioning has not completed yet.
   */
  @Column({ type: 'uuid', nullable: true })
  alertWebhookSecretRefId!: string | null;

  /**
   * SecretRef ID for the billing webhook HMAC secret (vault-backed).
   * Null if provisioning has not completed yet.
   */
  @Column({ type: 'uuid', nullable: true })
  billingWebhookSecretRefId!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
