import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds AGENT_CREATE, AGENT_READ, AGENT_UPDATE, AGENT_DELETE to the
 * permissions_permissionenum_enum Postgres type.
 *
 * These values were added to the shared-dto PermissionENUM TypeScript enum
 * alongside the AgentsAndExecutionTarget migration (1781800000000) but the
 * corresponding ALTER TYPE was omitted. Per memory
 * feedback_postgres-enum-alter-type-migration: TypeORM does not auto-sync
 * enum additions; a separate migration is required.
 *
 * The IF NOT EXISTS pattern (via a PL/pgSQL block) makes the migration
 * idempotent — safe to run on DBs that were partially migrated or on fresh
 * DBs where synchronize:true ran ahead of the migration.
 */
export class AddAgentPermissionEnumValues1781850000000 implements MigrationInterface {
  name = 'AddAgentPermissionEnumValues1781850000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_enum e
          JOIN pg_type t ON t.oid = e.enumtypid
          WHERE t.typname = 'permissions_permissionenum_enum'
            AND e.enumlabel = 'AGENT_CREATE'
        ) THEN
          ALTER TYPE "permissions_permissionenum_enum" ADD VALUE 'AGENT_CREATE';
        END IF;
      END
      $$;
    `);
    await queryRunner.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_enum e
          JOIN pg_type t ON t.oid = e.enumtypid
          WHERE t.typname = 'permissions_permissionenum_enum'
            AND e.enumlabel = 'AGENT_READ'
        ) THEN
          ALTER TYPE "permissions_permissionenum_enum" ADD VALUE 'AGENT_READ';
        END IF;
      END
      $$;
    `);
    await queryRunner.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_enum e
          JOIN pg_type t ON t.oid = e.enumtypid
          WHERE t.typname = 'permissions_permissionenum_enum'
            AND e.enumlabel = 'AGENT_UPDATE'
        ) THEN
          ALTER TYPE "permissions_permissionenum_enum" ADD VALUE 'AGENT_UPDATE';
        END IF;
      END
      $$;
    `);
    await queryRunner.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_enum e
          JOIN pg_type t ON t.oid = e.enumtypid
          WHERE t.typname = 'permissions_permissionenum_enum'
            AND e.enumlabel = 'AGENT_DELETE'
        ) THEN
          ALTER TYPE "permissions_permissionenum_enum" ADD VALUE 'AGENT_DELETE';
        END IF;
      END
      $$;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Postgres does not support DROP VALUE from an enum.
    // To revert: delete all rows using these values, then recreate the type
    // without them. Since AGENT permissions are only ever inserted by
    // rbacSeed.service.ts (and can be re-seeded), a full recreation is not
    // necessary in practice. Omit for now.
  }
}
