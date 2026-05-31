import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * S14 HIGH-2: Fix agents table default from gen_random_uuid() to uuidv7().
 *
 * The InitialSchema migration emitted:
 *   "agentId" uuid DEFAULT gen_random_uuid() NOT NULL
 *
 * But the Agent entity declares @PrimaryUuidV7Column() which expects the DB
 * default to call uuidv7(). Any INSERT that relies on the DB-side default
 * (no app-supplied id) produces a v4 UUID — breaking time-ordered pagination.
 *
 * The @BeforeInsert ensureAgentId() hook added to the entity (shared-dto S14)
 * makes app-side inserts safe, but the DB-side default should match for
 * belt-and-suspenders correctness (direct SQL inserts, seed scripts, etc.).
 *
 * The uuidv7() extension function is installed by the InitialSchema preamble
 * (CREATE EXTENSION IF NOT EXISTS "uuid-ossp" ... is already present; uuidv7
 * is a separate helper that has been in use throughout the schema for all other
 * primary key columns).
 *
 * Audit ref: 2026-05-29-shared-dto.md HIGH-2
 */
export class FixAgentDefaultToUuidv7_1780235861000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE public.agents
        ALTER COLUMN "agentId" SET DEFAULT uuidv7()
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE public.agents
        ALTER COLUMN "agentId" SET DEFAULT gen_random_uuid()
    `);
  }
}
