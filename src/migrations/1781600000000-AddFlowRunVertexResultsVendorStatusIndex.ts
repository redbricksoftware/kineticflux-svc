import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Partial composite index serving the two platform-connector-vendor-health
 * query shapes:
 *   (1) VendorBreakdownProbe: GROUP BY vendor, status, error fields
 *       WHERE vendor IS NOT NULL AND "createdAt" > now() - interval '24 hours'
 *   (2) RecentVendorFailuresProbe: ORDER BY "createdAt" DESC LIMIT 50
 *       WHERE vendor IS NOT NULL AND status IN (...) AND "createdAt" > now() - interval '7 days'
 *
 * Composite shape (vendor, status, "createdAt" DESC) leads with the most
 * selective equality predicate first, then the next-most-selective, then
 * the sort key — textbook composite design. Partial on `vendor IS NOT NULL`
 * because native-component (vendor=NULL) rows are excluded from the surface
 * and shouldn't bloat the index.
 */
export class AddFlowRunVertexResultsVendorStatusIndex1781600000000 implements MigrationInterface {
  // CREATE INDEX CONCURRENTLY cannot run inside BEGIN/COMMIT.
  public transaction = false as const;

  public async up(qr: QueryRunner): Promise<void> {
    await qr.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS
         "IX_flow_run_vertex_results_vendor_status_created"
         ON flow_run_vertex_results (vendor, status, "createdAt" DESC)
         WHERE vendor IS NOT NULL`,
    );
  }

  public async down(qr: QueryRunner): Promise<void> {
    await qr.query(
      `DROP INDEX CONCURRENTLY IF EXISTS
         "IX_flow_run_vertex_results_vendor_status_created"`,
    );
  }
}
