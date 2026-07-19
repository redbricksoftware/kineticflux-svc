import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddFlowRunVertexResultParkedEventSeqs1780310000000 implements MigrationInterface {
  name = 'AddFlowRunVertexResultParkedEventSeqs1780310000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // parkedEventSeqs mirrors appliedEventSeqs (bigint[]); existing rows backfill to '{}'.
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" ADD COLUMN IF NOT EXISTS "parkedEventSeqs" bigint[] NOT NULL DEFAULT '{}'::bigint[]`);
    // Served-tier identity (ROULETTE-2B 8c) — persisted so cron/belt reject bodies
    // replay KF_TIER usage faithfully. Nullable: only tier-routed rows carry them.
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" ADD COLUMN IF NOT EXISTS "tierKey" text`);
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" ADD COLUMN IF NOT EXISTS "tierVersion" text`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" DROP COLUMN IF EXISTS "tierVersion"`);
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" DROP COLUMN IF EXISTS "tierKey"`);
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" DROP COLUMN IF EXISTS "parkedEventSeqs"`);
  }
}
