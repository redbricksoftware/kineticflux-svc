import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Typed Flow I/O contract: add `flow_versions.interface` jsonb.
 *
 * shared-dto's FlowVersion entity gained an optional `flowInterface` property
 * mapped to the DB column `interface` (`@Column({ name: 'interface', type:
 * 'jsonb', nullable: true })`). svc computes this typed I/O signature from a
 * version's FlowInputTrigger on save (see flows/services/flowInterface.util).
 *
 * Nullable + additive: legacy/non-callable versions (no FlowInputTrigger) keep
 * `interface = NULL` and are simply recomputed on their next save — no backfill
 * is required because no caller relies on the column until a flow declares an
 * input trigger. Safe in both directions.
 *
 * Owned by the flows domain (typed Flow I/O contract slice).
 */
export class AddFlowVersionInterface1780235877000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "flow_versions" ADD COLUMN IF NOT EXISTS "interface" jsonb`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "flow_versions" DROP COLUMN IF EXISTS "interface"`,
    );
  }
}
