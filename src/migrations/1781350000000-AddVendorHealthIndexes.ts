import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * For the two queries of the vendor health page, which staff leave open and which asks
 * every 30 seconds: no index began with "createdAt", so each read the whole month
 * (svc-080-04). Partial, because most steps are our own and hardly any call fails.
 *
 * The predicates must stay as wide as the queries: BUILT_IN_NAMESPACES may grow, but if
 * a name goes from it, these indexes are of no use until they are made again.
 *
 * CREATE INDEX on the parent covers each partition, also those to come. It blocks writes
 * to the table while it runs: CONCURRENTLY is not possible for a partitioned table.
 */
export class AddVendorHealthIndexes1781350000000 implements MigrationInterface {
  name = 'AddVendorHealthIndexes1781350000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE INDEX "IDX_flow_run_vertex_results_vendor_calls" ON "flow_run_vertex_results" ("createdAt") WHERE "vendor" NOT IN ('core', 'kineticflux')`);
    await queryRunner.query(`CREATE INDEX "IDX_flow_run_vertex_results_vendor_failures" ON "flow_run_vertex_results" ("createdAt") WHERE "vendor" NOT IN ('core', 'kineticflux') AND "status" IN ('FAILED', 'FAILED_HANDLED', 'TIMED_OUT')`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_flow_run_vertex_results_vendor_failures"`);
    await queryRunner.query(`DROP INDEX "IDX_flow_run_vertex_results_vendor_calls"`);
  }
}
