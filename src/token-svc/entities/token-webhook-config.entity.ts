import { Column, CreateDateColumn, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/**
 * Stores the per-org HMAC secrets and token-svc registration metadata needed
 * for webhook ingress.
 *
 * One row per svc Organization. Created (or upserted) by
 * TokenSvcProvisioningService when a new org is saved.
 *
 * svc-20-F3: webhook signing secrets are now stored in Vault via SecretRefs.
 * New rows populate `alertWebhookSecretRefId` / `billingWebhookSecretRefId`
 * (vault-backed).  The legacy plaintext columns (`alertWebhookSecret` /
 * `billingWebhookSecret`) are nullable and retained for fallback on rows
 * predating migration 1780235887000; they will be dropped once all rows are
 * migrated.  New code MUST write the secretRefId and leave the plaintext
 * columns null.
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
   * Set on rows written after migration 1780235887000.
   * Null on legacy rows (use `alertWebhookSecret` fallback).
   */
  @Column({ type: 'uuid', nullable: true })
  alertWebhookSecretRefId!: string | null;

  /**
   * SecretRef ID for the billing webhook HMAC secret (vault-backed).
   * Set on rows written after migration 1780235887000.
   * Null on legacy rows (use `billingWebhookSecret` fallback).
   */
  @Column({ type: 'uuid', nullable: true })
  billingWebhookSecretRefId!: string | null;

  /**
   * Legacy plaintext alert webhook secret (nullable post-migration).
   * Only populated on rows predating 1780235887000. New writes leave this null.
   * @deprecated Use alertWebhookSecretRefId instead.
   */
  @Column({ type: 'text', nullable: true })
  alertWebhookSecret!: string | null;

  /**
   * Legacy plaintext billing webhook secret (nullable post-migration).
   * Only populated on rows predating 1780235887000. New writes leave this null.
   * @deprecated Use billingWebhookSecretRefId instead.
   */
  @Column({ type: 'text', nullable: true })
  billingWebhookSecret!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
