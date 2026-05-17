import { MigrationInterface, QueryRunner } from 'typeorm';

export class EnableTrigramAndCreatePlatformSearchIndexes1780100000001 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    // Postgres extension MUST exist before the GIN trigram indexes can be created.
    await queryRunner.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`);

    // organizations: "name" and "externalOrgId" (both camelCase, as stored in DB)
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_orgs_name_trgm"        ON "organizations" USING GIN ("name" gin_trgm_ops)`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_orgs_external_id_trgm" ON "organizations" USING GIN ("externalOrgId" gin_trgm_ops)`);

    // users: actual email column is "emailOrUserName"; actual display-name column is "name"
    // (the schema has no "email" or "fullName" columns — adjusted from verbatim spec)
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_users_email_trgm"      ON "users" USING GIN ("emailOrUserName" gin_trgm_ops)`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_users_full_name_trgm"  ON "users" USING GIN ("name" gin_trgm_ops)`);

    // flows: "name" column matches spec exactly
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_flows_name_trgm"       ON "flows" USING GIN ("name" gin_trgm_ops)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_flows_name_trgm"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_users_full_name_trgm"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_users_email_trgm"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_orgs_external_id_trgm"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_orgs_name_trgm"`);
    // Note: pg_trgm extension intentionally NOT dropped (other features may depend on it).
  }
}
