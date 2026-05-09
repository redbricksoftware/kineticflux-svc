import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Seeds the `connector_rate_limits` table with global-default rows for every
 * vendor we know about in v1, even those whose connectors are not yet wired
 * for `consume()` adoption. Shipping catalog rows now means the dashboard
 * widget can render values the moment a connector starts calling `consume()`.
 *
 * v1 catalog (spec §10):
 *   vendor  | limitName        | maxRequests | windowSeconds | alertThresholdPct | notes
 *   adp     | core             | 60          | 60            | 80                | placeholder; confirm with ADP rep
 *   slack   | core             | 100         | 60            | 80                | Web API Tier 2
 *   slack   | chat.postMessage | 1           | 1             | 80                | Strict per-channel; treated as per-org for v1
 *   stripe  | core             | 100         | 1             | 80                | API rate limit, live mode
 *
 * Connector FK constraint:
 *   `connector_rate_limits.connectorId` → `connectors.connectorId` (ON DELETE CASCADE).
 *   Each INSERT uses a subquery against `connectors.vendor` so the seed is
 *   conditional — rows whose vendor does not yet have a `connectors` row are
 *   silently skipped. This prevents a runtime FK violation if the connectors
 *   seed migration has not run yet.
 *
 * NOTE: The `connectors` table is seeded by `ConnectorSeedService` at application
 * bootstrap (not a migration), so it IS populated by the time migrations run
 * against a live database. However, for safety in test/CI environments where the
 * seed service may not have run, the conditional INSERT pattern is used.
 *
 * Spec: meta/docs/superpowers/specs/2026-05-08-rate-limit-instrumentation-design.md §10
 */
export class SeedRateLimitCatalog1778700000001 implements MigrationInterface {
  private readonly rows: Array<{
    vendor: string;
    limitName: string;
    maxRequests: number;
    windowSeconds: number;
    alertThresholdPct: number;
    notes: string;
  }> = [
    {
      vendor: 'adp',
      limitName: 'core',
      maxRequests: 60,
      windowSeconds: 60,
      alertThresholdPct: 80,
      notes: 'Placeholder; confirm exact limit with ADP rep. Ref: https://developers.adp.com/docs/rate-limits',
    },
    {
      vendor: 'slack',
      limitName: 'core',
      maxRequests: 100,
      windowSeconds: 60,
      alertThresholdPct: 80,
      notes: 'Web API Tier 2; most methods fall under this bucket. Ref: https://api.slack.com/docs/rate-limits',
    },
    {
      vendor: 'slack',
      limitName: 'chat.postMessage',
      maxRequests: 1,
      windowSeconds: 1,
      alertThresholdPct: 80,
      notes: 'Strict per-channel limit; treated as per-org for v1. Ref: https://api.slack.com/docs/rate-limits#tier_t5',
    },
    {
      vendor: 'stripe',
      limitName: 'core',
      maxRequests: 100,
      windowSeconds: 1,
      alertThresholdPct: 80,
      notes: 'Standard live-mode API rate limit. Ref: https://stripe.com/docs/rate-limits',
    },
  ];

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const row of this.rows) {
      // Conditional insert: only when the vendor's connector row exists.
      // If the connector seed has not run, the subquery returns NULL and the
      // INSERT is a no-op (INSERT INTO ... SELECT ... WHERE connectorId IS NOT NULL).
      await queryRunner.query(
        `
        INSERT INTO "connector_rate_limits"
          ("connectorId", "vendor", "limitName", "maxRequests", "windowSeconds", "alertThresholdPct", "notes")
        SELECT
          c."connectorId",
          $1,
          $2,
          $3,
          $4,
          $5,
          $6
        FROM "connectors" c
        WHERE c."vendor" = $1
          AND NOT EXISTS (
            SELECT 1
            FROM "connector_rate_limits" existing
            WHERE existing."connectorId"  = c."connectorId"
              AND existing."limitName"    = $2
              AND existing."organizationId" IS NULL
          )
        `,
        [row.vendor, row.limitName, row.maxRequests, row.windowSeconds, row.alertThresholdPct, row.notes],
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const row of this.rows) {
      await queryRunner.query(
        `
        DELETE FROM "connector_rate_limits"
        WHERE "vendor"      = $1
          AND "limitName"   = $2
          AND "organizationId" IS NULL
        `,
        [row.vendor, row.limitName],
      );
    }
  }
}
