import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Creates the `connector_rate_limits` table — the catalog of vendor-published
 * rate limits.
 *
 * Key design choices (spec §3.2):
 *  - `connectorId` FK → `connectors` ON DELETE CASCADE (orphan cleanup).
 *  - `vendor` is denormalized for fast read-path key construction.
 *  - `organizationId` is nullable: NULL = global default; non-null = per-org
 *    override (v1 uses global defaults only).
 *  - Uniqueness: two partial strategies —
 *      (a) partial unique index on (connectorId, limitName) WHERE organizationId IS NULL
 *          so only one global default per (connector, limitName).
 *      (b) full unique index on (connectorId, limitName, organizationId) covering
 *          per-org overrides (where organizationId IS NOT NULL).
 *    Postgres treats NULL != NULL in a standard unique index, so two NULL rows
 *    for the same (connectorId, limitName) would not conflict — hence the
 *    partial index for the global-default case.
 *  - Indexes on `organizationId` and `vendor` for the dashboard read path.
 *
 * Spec: meta/docs/superpowers/specs/2026-05-08-rate-limit-instrumentation-design.md §3.2, §10
 */
export class CreateConnectorRateLimits1778700000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "connector_rate_limits" (
        "connectorRateLimitId" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "connectorId"          uuid NOT NULL,
        "vendor"               text NOT NULL,
        "limitName"            text NOT NULL,
        "maxRequests"          integer NOT NULL,
        "windowSeconds"        integer NOT NULL,
        "alertThresholdPct"    integer NOT NULL DEFAULT 80,
        "notes"                text,
        "organizationId"       uuid,
        "createdDate"          TIMESTAMP NOT NULL DEFAULT now(),
        "updatedDate"          TIMESTAMP NOT NULL DEFAULT now(),
        "modifiedByUserId"     uuid,
        "deletedDate"          TIMESTAMP,
        CONSTRAINT "PK_connector_rate_limits" PRIMARY KEY ("connectorRateLimitId"),
        CONSTRAINT "CHK_connector_rate_limits_threshold" CHECK ("alertThresholdPct" BETWEEN 1 AND 99)
      )
    `);

    // FK → connectors: cascade delete so orphan rows vanish when a connector is removed.
    await queryRunner.query(`
      ALTER TABLE "connector_rate_limits"
        ADD CONSTRAINT "FK_crl_connector"
          FOREIGN KEY ("connectorId")
          REFERENCES "connectors"("connectorId")
          ON DELETE CASCADE
    `);

    // Partial unique index: at most one global default per (connector, limitName).
    // WHERE organizationId IS NULL scopes the constraint to global-default rows only.
    await queryRunner.query(`
      CREATE UNIQUE INDEX "UQ_crl_global_default"
        ON "connector_rate_limits" ("connectorId", "limitName")
        WHERE "organizationId" IS NULL
    `);

    // Standard unique index: per-org overrides — (connectorId, limitName, organizationId).
    // Postgres unique index on three NOT-NULL columns produces the correct dedup behaviour
    // for non-null organizationId rows.
    await queryRunner.query(`
      CREATE UNIQUE INDEX "UQ_crl_per_org"
        ON "connector_rate_limits" ("connectorId", "limitName", "organizationId")
        WHERE "organizationId" IS NOT NULL
    `);

    // Supporting indexes for the dashboard read path.
    await queryRunner.query(`CREATE INDEX "IDX_crl_organization_id" ON "connector_rate_limits" ("organizationId")`);
    await queryRunner.query(`CREATE INDEX "IDX_crl_vendor"          ON "connector_rate_limits" ("vendor")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_crl_vendor"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_crl_organization_id"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "UQ_crl_per_org"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "UQ_crl_global_default"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "connector_rate_limits"`);
  }
}
