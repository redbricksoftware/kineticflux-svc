import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * CHALLENGE-AUDIT-TRAIL (ruling #15) — add 'CHALLENGE' to the shared
 * `webhook_deliveries_result_enum`.
 *
 * A vendor endpoint-ownership challenge (Zoom `endpoint.url_validation`,
 * monday `create_webhook`) previously wrote NO `webhook_deliveries` row at
 * all — there was no audit trail that a challenge was ever served. Every
 * existing `WebhookDeliveryResultENUM` member is a run-path outcome, and the
 * only one that could plausibly be reused — ACCEPTED — is the key of the
 * partial unique index `UNIQUE ("triggerId","bodyHash") WHERE result =
 * 'ACCEPTED'` (migration 1780235885000): writing it for a challenge would
 * leave that index holding a claim-less row with a null flowRunId and 409
 * the next genuine delivery of that body for the rest of the dedup window.
 * CHALLENGE is an honest new member instead — see
 * `WebhookIngressService.recordChallenge`.
 *
 * ADD VALUE IF NOT EXISTS is a safe no-op on fresh DBs and hand-patched
 * dev/test DBs. Enum value removal is unsafe in Postgres, so down() is
 * intentionally a no-op (same posture as every other ADD VALUE migration in
 * this tree, e.g. AddOpenaiAssistProviderEnumValue1780235900000).
 */
export class AddChallengeWebhookDeliveryResultEnumValue1780550000000 implements MigrationInterface {
  name = 'AddChallengeWebhookDeliveryResultEnumValue1780550000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."webhook_deliveries_result_enum" ADD VALUE IF NOT EXISTS 'CHALLENGE'`);
  }

  public async down(): Promise<void> {
    // enum value removal is unsafe; no-op
  }
}
