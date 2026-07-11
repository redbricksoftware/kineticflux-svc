import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * SEC-B-01 (security review, Flux B Task 21): a nullable text column
 * mirroring modelSlug/providerSlug — records whether a vertex's usage was
 * KF_TIER or BYO so the read-side service can mask modelSlug/providerSlug
 * for KF_TIER rows on org-facing surfaces without touching the persisted
 * values billing-retry paths depend on. See
 * FlowRunVertexResult.providerSource's doc comment in shared-dto.
 */
export class AddFlowRunVertexResultProviderSource1780236001000 implements MigrationInterface {
  name = 'AddFlowRunVertexResultProviderSource1780236001000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" ADD COLUMN IF NOT EXISTS "providerSource" text`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" DROP COLUMN IF EXISTS "providerSource"`);
  }
}
