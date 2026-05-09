import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Creates the `run_artifact` table and `runners` table (new) for
 * Artifact Storage Phase 1 (S3).
 *
 * `run_artifact` columns match RunArtifact entity in shared-dto commit 8589599.
 * `runners` columns match Runner entity in shared-dto commit 8589599.
 *
 * Indexes created here:
 *   run_artifact_org_run_idx     ON run_artifact (organization_id, flow_run_id)
 *   run_artifact_org_created_idx ON run_artifact (organization_id, created_at DESC)
 *   run_artifact_expires_idx     ON run_artifact (expires_at) WHERE expires_at IS NOT NULL
 *
 * The partial index (run_artifact_expires_idx) cannot be expressed via TypeORM
 * entity decorators — it is created manually here.
 *
 * FKs:
 *   run_artifact.flow_run_id    → flow_runs.flowRunId ON DELETE CASCADE
 *   run_artifact.organization_id → organizations.organizationId ON DELETE CASCADE
 *
 * See: meta/docs/superpowers/specs/2026-05-08-artifact-storage-design.md §4, §3.1
 */
export class CreateRunArtifactsAndRunners1778800000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    // -------------------------------------------------------------------------
    // 1. Create destination_kind_enum type
    // -------------------------------------------------------------------------
    await queryRunner.query(`
      CREATE TYPE "public"."destination_kind_enum" AS ENUM (
        'S3',
        'SFTP',
        'LOCAL_FS'
      )
    `);

    // -------------------------------------------------------------------------
    // 2. Create run_artifact table
    // -------------------------------------------------------------------------
    await queryRunner.query(`
      CREATE TABLE "run_artifact" (
        "runArtifactId"    UUID        NOT NULL DEFAULT gen_random_uuid(),
        "organizationId"   UUID        NOT NULL,
        "flowRunId"        UUID        NOT NULL,
        "vertexId"         VARCHAR(64) NOT NULL,
        "destinationKind"  "public"."destination_kind_enum" NOT NULL,
        "destinationRef"   JSONB       NOT NULL,
        "filename"         VARCHAR(255) NOT NULL,
        "mimeType"         VARCHAR(127) NOT NULL,
        "sizeBytes"        BIGINT      NOT NULL,
        "checksum"         VARCHAR(64) NOT NULL,
        "createdAt"        TIMESTAMPTZ NOT NULL DEFAULT now(),
        "expiresAt"        TIMESTAMPTZ NULL,
        "metadataJson"     JSONB       NULL,
        "createdDate"      TIMESTAMPTZ NOT NULL DEFAULT now(),
        "updatedDate"      TIMESTAMPTZ NOT NULL DEFAULT now(),
        "modifiedByUser"   TEXT        NULL,
        CONSTRAINT "PK_run_artifact" PRIMARY KEY ("runArtifactId"),
        CONSTRAINT "FK_run_artifact_organization"
          FOREIGN KEY ("organizationId") REFERENCES "organizations" ("organizationId") ON DELETE CASCADE,
        CONSTRAINT "FK_run_artifact_flow_run"
          FOREIGN KEY ("flowRunId") REFERENCES "flow_runs" ("flowRunId") ON DELETE CASCADE
      )
    `);

    // Composite index: list-for-run
    await queryRunner.query(`
      CREATE INDEX "run_artifact_org_run_idx"
        ON "run_artifact" ("organizationId", "flowRunId")
    `);

    // Composite index: org-wide recency list
    await queryRunner.query(`
      CREATE INDEX "run_artifact_org_created_idx"
        ON "run_artifact" ("organizationId", "createdAt" DESC)
    `);

    // Partial index: retention sweep (S3 rows only — has expiresAt set)
    await queryRunner.query(`
      CREATE INDEX "run_artifact_expires_idx"
        ON "run_artifact" ("expiresAt")
        WHERE "expiresAt" IS NOT NULL
    `);

    // -------------------------------------------------------------------------
    // 3. Create runners table (new — no pre-existing table)
    // -------------------------------------------------------------------------
    await queryRunner.query(`
      CREATE TABLE "runners" (
        "runnerId"          UUID        NOT NULL DEFAULT gen_random_uuid(),
        "hostname"          TEXT        NOT NULL,
        "selfHosted"        BOOLEAN     NOT NULL DEFAULT false,
        "capabilitiesJson"  JSONB       NULL,
        "lastHeartbeatAt"   TIMESTAMPTZ NULL,
        "active"            BOOLEAN     NOT NULL DEFAULT true,
        "createdAt"         TIMESTAMPTZ NOT NULL DEFAULT now(),
        "updatedAt"         TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT "PK_runners" PRIMARY KEY ("runnerId")
      )
    `);

    await queryRunner.query(`
      CREATE INDEX "IDX_runners_hostname" ON "runners" ("hostname")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "run_artifact"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "runners"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "public"."destination_kind_enum"`);
  }
}
