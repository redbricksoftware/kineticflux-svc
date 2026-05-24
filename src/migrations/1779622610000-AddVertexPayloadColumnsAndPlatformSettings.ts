import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddVertexPayloadColumnsAndPlatformSettings1779622610000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS platform_settings (
        key VARCHAR(128) PRIMARY KEY,
        value TEXT NOT NULL,
        description TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_by UUID
      );
    `);

    await queryRunner.query(`
      ALTER TABLE flow_run_vertex_results
        ADD COLUMN IF NOT EXISTS input_payload jsonb DEFAULT NULL,
        ADD COLUMN IF NOT EXISTS output_payload jsonb DEFAULT NULL,
        ADD COLUMN IF NOT EXISTS payload_purged_at timestamptz DEFAULT NULL;
    `);

    await queryRunner.query(`
      INSERT INTO platform_settings (key, value, description)
      VALUES (
        'vertex_payload_retention_days',
        '30',
        'Days to retain full vertex I/O payloads before purging'
      )
      ON CONFLICT (key) DO NOTHING;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE flow_run_vertex_results
        DROP COLUMN IF EXISTS input_payload,
        DROP COLUMN IF EXISTS output_payload,
        DROP COLUMN IF EXISTS payload_purged_at;
    `);
    await queryRunner.query(`DELETE FROM platform_settings WHERE key = 'vertex_payload_retention_days';`);
    await queryRunner.query(`DROP TABLE IF EXISTS platform_settings;`);
  }
}
