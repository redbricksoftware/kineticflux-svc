import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Composite index serving the four platform-webhook-deliverability queries:
 *   (1) 24h inbound volume rollup
 *   (2) reject-rate by vendor (inbound, result != ACCEPTED)
 *   (3) vendor breakdown (inbound)
 *   (4) outbound DLQ list (direction='outbound' AND result != ACCEPTED)
 *
 * All four lead with an equality on `direction`, optionally narrow by
 * `result`, and sort/range on `receivedAt` — that's a textbook
 * (low-cardinality eq, low-cardinality eq, sort key DESC) composite shape.
 */
export class AddWebhookDeliveriesCrossOrgIndex1781400000000 implements MigrationInterface {
  // CREATE INDEX CONCURRENTLY cannot run inside BEGIN/COMMIT.
  public transaction = false as const;

  public async up(qr: QueryRunner): Promise<void> {
    await qr.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS
         "IX_webhook_deliveries_direction_result_received"
         ON webhook_deliveries (direction, result, "receivedAt" DESC)`,
    );
  }

  public async down(qr: QueryRunner): Promise<void> {
    await qr.query(
      `DROP INDEX CONCURRENTLY IF EXISTS
         "IX_webhook_deliveries_direction_result_received"`,
    );
  }
}
