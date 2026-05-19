import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Bug #13: drop the `kind IN ('RUN_RECOVERED','AUTH_RECOVERED') OR
 * "resolvedAt" IS NULL OR "severity" = 'CRITICAL'` CHECK on `alerts`.
 *
 * The constraint was an INSERT-side intent guard ("non-recovery alerts must
 * start unresolved") but Postgres CHECK constraints run on every UPDATE too,
 * so the constraint blocked the recovery flow's UPDATE that sets resolvedAt
 * on an existing RUN_FAILED / AUTH_EXPIRED incident — exactly the path the
 * read model (alertsQuery, alertsRetention, findIncidentForRecovery) relies
 * on. Every run-terminal event was logging the constraint violation; the
 * alerts feed was silently incomplete.
 *
 * The INSERT-side intent is already enforced by application code in
 * `AlertService.insertFresh` and `AlertService.insertRecoveryAndResolveIncident`,
 * both of which hard-code `resolvedAt: null` on the INSERT. Dropping the
 * constraint does not weaken any real guarantee.
 *
 * The companion @Check decorator in shared-dto's Alert entity was removed in
 * shared-dto 3eb7ba4.
 */
export class DropAlertsResolvedAtCheck1780500000000 implements MigrationInterface {
  name = 'DropAlertsResolvedAtCheck1780500000000';

  async up(qr: QueryRunner): Promise<void> {
    await qr.query(`ALTER TABLE "alerts" DROP CONSTRAINT IF EXISTS "CHK_5747d743d9f0fa9ff1178b9032"`);
  }

  async down(qr: QueryRunner): Promise<void> {
    await qr.query(`ALTER TABLE "alerts" ADD CONSTRAINT "CHK_5747d743d9f0fa9ff1178b9032" CHECK ("kind" IN ('RUN_RECOVERED','AUTH_RECOVERED') OR "resolvedAt" IS NULL OR "severity" = 'CRITICAL')`);
  }
}
