import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreatePlatformHealthTransition1780800000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE platform_health_transition (
        id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        entity_id     varchar(64) NOT NULL,
        from_status   varchar(16) NOT NULL CHECK (from_status IN ('up','down','unknown')),
        to_status     varchar(16) NOT NULL CHECK (to_status   IN ('up','down')),
        at_ts         timestamptz NOT NULL,
        error_summary varchar(200),
        created_at    timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX idx_health_transition_at        ON platform_health_transition (at_ts DESC);
      CREATE INDEX idx_health_transition_entity_at ON platform_health_transition (entity_id, at_ts DESC);
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS platform_health_transition;`);
  }
}
