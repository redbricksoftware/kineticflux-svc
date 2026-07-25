import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * AUTODIAG task 2: opt-in columns on `flows` for automatic Assist diagnosis
 * of failed/timed-out runs. Mirrors `@kineticflux/shared-dto`'s `Flow` entity
 * `autoDiagnoseEnabled` / `autoDiagnoseCooldownHours` columns exactly.
 * Spec: meta/docs/superpowers/plans/2026-07-19-auto-diagnose-failed-flows.md
 */
export class AddFlowAutoDiagnoseColumns1780330000000 implements MigrationInterface {
  name = 'AddFlowAutoDiagnoseColumns1780330000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "flows" ADD COLUMN "autoDiagnoseEnabled" boolean NOT NULL DEFAULT false`);
    await q.query(`ALTER TABLE "flows" ADD COLUMN "autoDiagnoseCooldownHours" integer NOT NULL DEFAULT 1`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "flows" DROP COLUMN "autoDiagnoseCooldownHours"`);
    await q.query(`ALTER TABLE "flows" DROP COLUMN "autoDiagnoseEnabled"`);
  }
}
