import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Convert every svc-owned `timestamp without time zone` column to `timestamptz`,
 * pairing with the Foundation entity changes:
 *   - StandardFields.{createdDate,updatedDate,deletedDate} → timestamptz
 *     (shared-dto standardField.entity.ts; the comment there assigns the
 *     per-DB migration to Lane S — this is that migration for svc).
 *   - RefreshTokenSession.{lastUsed,expiresAt} → timestamptz
 *   - User.{verificationCodeExpiry,passwordResetCodeExpiresAt} → timestamptz
 *   - RoleMembership.deactivatedAt → timestamptz
 *
 * prod-review-2026-05-28.md HIGH "[shared-dto] RefreshTokenSession timestamps
 * use `timestamp`" + MEDIUM "[shared-dto] User entity uses `timestamp`".
 *
 * svc has always written UTC instants into these naive columns, so the
 * conversion reinterprets the stored value AS UTC: `... AT TIME ZONE 'UTC'`
 * applied to a `timestamp` yields the `timestamptz` for that wall-clock read in
 * UTC. This is value-preserving for our data (no shift), unlike the default
 * session-TZ cast.
 *
 * Partitioned tables (flow_runs, flow_run_vertex_results, run_artifacts) are
 * already timestamptz — they were rebuilt during partitioning — so they are
 * intentionally absent from the column map.
 */
export class AlterTimestamptzColumns1782500000000 implements MigrationInterface {
  name = 'AlterTimestamptzColumns1782500000000';

  // table -> columns. StandardFields audit trio is on every row here; the extra
  // columns are the entity-specific timestamptz fields Foundation flipped.
  private static readonly STANDARD = ['createdDate', 'updatedDate', 'deletedDate'];
  private static readonly COLUMNS: ReadonlyArray<{ table: string; cols: readonly string[] }> = [
    { table: 'alerts', cols: this.STANDARD },
    { table: 'assist_org_configs', cols: this.STANDARD },
    { table: 'assist_platform_configs', cols: this.STANDARD },
    { table: 'connector_instance_usages', cols: this.STANDARD },
    { table: 'connector_instances', cols: this.STANDARD },
    { table: 'connector_rate_limits', cols: this.STANDARD },
    { table: 'connectors', cols: this.STANDARD },
    { table: 'flow_secret_bindings', cols: this.STANDARD },
    { table: 'flow_versions', cols: this.STANDARD },
    { table: 'flows', cols: this.STANDARD },
    { table: 'organizations', cols: this.STANDARD },
    { table: 'permissions', cols: this.STANDARD },
    { table: 'refresh_token_sessions', cols: [...this.STANDARD, 'lastUsed', 'expiresAt'] },
    { table: 'role_memberships', cols: [...this.STANDARD, 'deactivatedAt'] },
    { table: 'role_permissions', cols: this.STANDARD },
    { table: 'roles', cols: this.STANDARD },
    { table: 'secret_refs', cols: this.STANDARD },
    { table: 'triggers', cols: this.STANDARD },
    { table: 'users', cols: [...this.STANDARD, 'passwordResetCodeExpiresAt', 'verificationCodeExpiry'] },
  ];

  async up(qr: QueryRunner): Promise<void> {
    for (const { table, cols } of AlterTimestamptzColumns1782500000000.COLUMNS) {
      for (const col of cols) {
        await qr.query(`ALTER TABLE "${table}" ALTER COLUMN "${col}" TYPE timestamptz USING "${col}" AT TIME ZONE 'UTC'`);
      }
    }
  }

  async down(qr: QueryRunner): Promise<void> {
    // Inverse: read the timestamptz back as a naive UTC wall-clock value.
    for (const { table, cols } of AlterTimestamptzColumns1782500000000.COLUMNS) {
      for (const col of cols) {
        await qr.query(`ALTER TABLE "${table}" ALTER COLUMN "${col}" TYPE timestamp USING "${col}" AT TIME ZONE 'UTC'`);
      }
    }
  }
}
