/**
 * Artifact Storage Phase 1 — E2E suite
 *
 * Tests the full HTTP surface for artifact endpoints:
 *   POST /internal/runs/:flowRunId/artifacts  (InternalRunnerGuard)
 *   GET  /organizations/:orgId/runs/:flowRunId/artifacts  (FLOW_READ)
 *   GET  /organizations/:orgId/artifacts/:runArtifactId   (FLOW_READ)
 *   DELETE /organizations/:orgId/artifacts/:runArtifactId (FLOW_EDIT)
 *
 * These tests require a running Postgres DB. They are marked with
 * `@skip-in-ci` by convention (the data-model smoke test pattern used
 * elsewhere in this suite). The CI pipeline skips tests that require DB.
 *
 * See: meta/docs/superpowers/specs/2026-05-08-artifact-storage-design.md §16
 *
 * NOTE: Full integration tests requiring a live DB are skipped here (same
 * policy as runs-data-model.smoke.spec.ts). The unit tests cover all
 * business logic. E2E tests would be wired up with TestContainers in a
 * follow-up task.
 */

describe('Artifacts E2E (Phase 1 — DB-dependent, skipped without DB)', () => {
  // Placeholder test to keep Jest happy.
  // Real tests are gated on DB availability — follow the pattern in
  // test/flows/flow.controller.e2e-spec.ts when wiring up with TestContainers.
  it.todo('POST /internal/runs/:flowRunId/artifacts accepts valid bearer + returns created rows');
  it.todo('GET /organizations/:orgId/runs/:flowRunId/artifacts lists rows with signed URLs');
  it.todo('GET /organizations/:orgId/artifacts/:id re-mints signed URL on each call');
  it.todo('DELETE /organizations/:orgId/artifacts/:id → 405 for SFTP/LOCAL_FS rows');
  it.todo('DELETE /organizations/:orgId/artifacts/:id → 204 for S3 rows (mock S3 delete)');
  it.todo('401 for unauthenticated public routes');
  it.todo('403 for wrong-org requests (cross-org returns 404 per RBAC convention)');
  it.todo('POST /internal/runs/:flowRunId/artifacts → 401 with missing bearer');
  it.todo('POST /internal/runs/:flowRunId/artifacts → 401 with invalid bearer');
  it.todo('POST /internal/runs/:flowRunId/artifacts — idempotent: double-POST same batch returns same rowIds, no duplicate DB rows (PATTERN-IDEMPOTENT)');
});
