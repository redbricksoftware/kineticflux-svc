import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * SVC-BUG-111: the delivery-claim table that makes billing-event fan-out
 * idempotent AND lets the fan-out become transactional.
 *
 * `POST /internal/notifications/billing-event` is retried by token-svc
 * (`CreditAlertDeliveryService`, `attempts: 6`, with `delivered_at` stamped only
 * after the call returns, plus a reconcile sweep that re-enqueues NULL
 * `delivered_at` rows). Each retry carries a fresh HMAC nonce, so the replay
 * guard never fires; every retry produced a duplicate in-app notification and a
 * duplicate SES email. `BillingEventDTO` carries no producer event id, so svc had
 * nothing to dedupe on.
 *
 * The unique `(organizationId, eventKey, recipientKey)` here IS the arbiter:
 * `INSERT … ON CONFLICT … DO UPDATE … WHERE claimedAt < now() - window RETURNING`
 * returns a row only to the delivery that actually won the claim, so concurrent
 * retries cannot both fan out. The staleness window keeps a legitimately-repeated
 * alert (identical text in a later billing period) deliverable rather than
 * suppressed forever.
 *
 * `uuidv7()` matches the `PrimaryUuidV7Column` convention every other table uses
 * (the function is created by InitialSchema).
 */
export class CreateBillingEventDeliveries1780490000000 implements MigrationInterface {
  name = 'CreateBillingEventDeliveries1780490000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "billing_event_deliveries" (
        "id"             uuid NOT NULL DEFAULT uuidv7(),
        "organizationId" uuid NOT NULL,
        "eventKey"       text NOT NULL,
        "recipientKey"   text NOT NULL,
        "claimedAt"      timestamp with time zone NOT NULL,
        "deliveryCount"  integer NOT NULL DEFAULT 1,
        "createdAt"      timestamp with time zone NOT NULL DEFAULT now(),
        CONSTRAINT "PK_billing_event_deliveries" PRIMARY KEY ("id")
      )
    `);

    // The arbiter. Named exactly as the entity's @Unique so a schema diff is quiet.
    await queryRunner.query(`ALTER TABLE "billing_event_deliveries"
       ADD CONSTRAINT "uq_billing_event_delivery" UNIQUE ("organizationId", "eventKey", "recipientKey")`);

    // Supports a future retention prune (claims are only useful for the length of
    // the dedupe window; nothing reads them older than that).
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_billing_event_delivery_claimed_at"
       ON "billing_event_deliveries" ("claimedAt")`);

    await queryRunner.query(`ALTER TABLE "billing_event_deliveries"
       ADD CONSTRAINT "FK_billing_event_deliveries_organization"
       FOREIGN KEY ("organizationId") REFERENCES "organizations"("organizationId") ON DELETE CASCADE`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "billing_event_deliveries"`);
  }
}
