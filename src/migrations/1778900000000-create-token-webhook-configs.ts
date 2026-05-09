import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 1. Extends `alerts_kind_enum` with two new budget-threshold values
 *    emitted by the token-svc webhook ingress.
 * 2. Creates `token_webhook_configs` — one row per org, storing the two
 *    per-org HMAC secrets used to verify inbound token-svc webhooks.
 *
 * NOTE: `ALTER TYPE … ADD VALUE` is not transactional in Postgres, so this
 * migration sets `transaction = false`. The table creation below is safe
 * regardless — it is idempotent via `IF NOT EXISTS`.
 *
 * See: meta/docs/superpowers/plans/2026-05-09-svc-token-webhook-ingress.md
 */
export class CreateTokenWebhookConfigs1778900000000 implements MigrationInterface {
  /** Must be false because ALTER TYPE ADD VALUE cannot run inside a transaction. */
  transaction = false;

  public async up(queryRunner: QueryRunner): Promise<void> {
    // ── 1. Extend the Postgres enum ────────────────────────────────────────
    // IF NOT EXISTS is supported since Postgres 9.3 and prevents double-apply.
    await queryRunner.query(`
      ALTER TYPE "public"."alerts_kind_enum"
        ADD VALUE IF NOT EXISTS 'BUDGET_THRESHOLD_WARNING';
    `);
    await queryRunner.query(`
      ALTER TYPE "public"."alerts_kind_enum"
        ADD VALUE IF NOT EXISTS 'BUDGET_THRESHOLD_CUTOFF';
    `);

    // ── 2. Create token_webhook_configs table ──────────────────────────────
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "token_webhook_configs" (
        "organizationId"       UUID        NOT NULL,
        "tokenSvcOrgId"        UUID        NULL,
        "alertWebhookSecret"   TEXT        NOT NULL,
        "billingWebhookSecret" TEXT        NOT NULL,
        "createdAt"            TIMESTAMPTZ NOT NULL DEFAULT now(),
        "updatedAt"            TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT "PK_token_webhook_configs"
          PRIMARY KEY ("organizationId"),
        CONSTRAINT "FK_token_webhook_configs_organization"
          FOREIGN KEY ("organizationId")
          REFERENCES "organizations" ("organizationId")
          ON DELETE CASCADE
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "token_webhook_configs"`);
    // Note: Postgres does not support removing enum values once added.
    // The BUDGET_THRESHOLD_* values cannot be rolled back without recreating
    // the entire enum type, which would require a full table rewrite of `alerts`.
    // Acceptable for pre-launch; document here for future awareness.
  }
}
