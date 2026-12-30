import type { MigrationInterface, QueryRunner } from 'typeorm';

/** The models behind each capability tier, which the private token service kept. Nothing is copied from there. */
export class CreateTierRoutings1781560000000 implements MigrationInterface {
  name = 'CreateTierRoutings1781560000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'tier_routings_tier_key_enum') THEN
      CREATE TYPE "public"."tier_routings_tier_key_enum" AS ENUM ('SWIFT','FOCUS','DEEP'); END IF; END $$;`);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "tier_routings" (
        "id" uuid NOT NULL DEFAULT uuidv7(),
        "tierKey" "public"."tier_routings_tier_key_enum" NOT NULL,
        "version" character varying(16) NOT NULL,
        "status" character varying(16) NOT NULL DEFAULT 'DRAFT',
        "candidates" jsonb NOT NULL,
        "capabilityFloor" jsonb NOT NULL,
        "slaProfile" jsonb NOT NULL,
        "publishedAt" TIMESTAMP WITH TIME ZONE,
        "publishedByUserId" uuid,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "revision" integer NOT NULL DEFAULT 1,
        CONSTRAINT "pk_tier_routings" PRIMARY KEY ("id"),
        CONSTRAINT "uq_tier_routings_tier_version" UNIQUE ("tierKey", "version"),
        CONSTRAINT "chk_tier_routings_status" CHECK (("status" = 'DRAFT' AND "publishedAt" IS NULL) OR ("status" = 'PUBLISHED' AND "publishedAt" IS NOT NULL)),
        CONSTRAINT "chk_tier_routings_candidates" CHECK (jsonb_typeof("candidates") = 'array' AND jsonb_array_length("candidates") > 0)
      )
    `);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_tier_routings_tier_status" ON "tier_routings" ("tierKey", "status")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "tier_routings"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "public"."tier_routings_tier_key_enum"`);
  }
}
