import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Connector OAuth-app credential store (spec 2026-08-21). One row per vendor
 * per deployment; secrets live in Vault at credentialsVaultPath — this table
 * carries only non-secret deployment config. Mirrors
 * `@kineticflux/shared-dto`'s `ConnectorOauthApp` entity exactly.
 *
 * StandardFields columns (`modifiedByUserId`, `deletedDate`, `createdDate`,
 * `updatedDate`) are mirrored from the entity's
 * `@Column(() => StandardFields, { prefix: false })` embed — see
 * `1780340000000-CreateFlowDiagnoses.ts` for the same column set on another
 * StandardFields-embedding table. `updatedByUserId` is a separate, un-FK'd
 * plain column on the entity (mirrors `AssistPlatformConfig.updatedByUserId`
 * in InitialSchema — only the StandardFields-relation `modifiedByUserId` gets
 * a FK, not this one).
 *
 * Also adds `CONNECTOR_APP_CONFIGURE` to the native Postgres `permission_enum`
 * type. Must ship in the SAME migration as the RbacSeedService GRANT_MATRIX
 * update (see `1780280001000-AddMcpServerPermissions.ts`) — a missing ADD
 * VALUE here breaks RbacSeedService boot the moment the matrix references a
 * value Postgres doesn't know about yet. `ADD VALUE` cannot run in the same
 * transaction as a later statement that USES the new value, but nothing else
 * in this migration references it, so the default transaction mode is safe.
 */
export class CreateConnectorOauthApps1781200000000 implements MigrationInterface {
  name = 'CreateConnectorOauthApps1781200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."permission_enum" ADD VALUE IF NOT EXISTS 'CONNECTOR_APP_CONFIGURE'`);
    await queryRunner.query(`CREATE TABLE IF NOT EXISTS "connector_oauth_apps" (
      "connectorOauthAppId" uuid PRIMARY KEY DEFAULT uuidv7(),
      "vendor" text NOT NULL,
      "credentialsVaultPath" text,
      "redirectUri" text,
      "config" jsonb,
      "enabled" boolean NOT NULL DEFAULT true,
      "updatedByUserId" uuid,
      "modifiedByUserId" uuid REFERENCES "users"("userId"),
      "deletedDate" timestamptz,
      "createdDate" timestamptz NOT NULL DEFAULT now(),
      "updatedDate" timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_connector_oauth_apps_vendor" ON "connector_oauth_apps" ("vendor")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Enum value removal is unsafe in Postgres — no-op (same posture as every
    // other ADD VALUE migration in this tree). The table drop is real.
    await queryRunner.query(`DROP TABLE IF EXISTS "connector_oauth_apps"`);
  }
}
