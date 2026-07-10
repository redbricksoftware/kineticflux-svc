import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CommunityTemplates1780235903000 implements MigrationInterface {
  name = 'CommunityTemplates1780235903000';

  public async up(q: QueryRunner): Promise<void> {
    // New enum types (guarded, squashed-baseline-safe)
    await q.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'template_attribution_enum') THEN
      CREATE TYPE "public"."template_attribution_enum" AS ENUM ('ORG_NAME', 'ANONYMOUS'); END IF; END $$;`);
    await q.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'template_review_status_enum') THEN
      CREATE TYPE "public"."template_review_status_enum" AS ENUM ('SCANNING', 'LIVE', 'PENDING_REVIEW', 'REJECTED', 'SUSPENDED'); END IF; END $$;`);
    await q.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'template_report_reason_enum') THEN
      CREATE TYPE "public"."template_report_reason_enum" AS ENUM ('MALICIOUS', 'BROKEN', 'INAPPROPRIATE', 'PII_EXPOSED', 'OTHER'); END IF; END $$;`);
    await q.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'template_report_status_enum') THEN
      CREATE TYPE "public"."template_report_status_enum" AS ENUM ('OPEN', 'RESOLVED'); END IF; END $$;`);

    // templates: community columns
    await q.query(`ALTER TABLE "templates"
      ADD COLUMN IF NOT EXISTS "publishedByUserId" uuid,
      ADD COLUMN IF NOT EXISTS "attribution" "public"."template_attribution_enum",
      ADD COLUMN IF NOT EXISTS "reviewStatus" "public"."template_review_status_enum",
      ADD COLUMN IF NOT EXISTS "scanVerdict" jsonb,
      ADD COLUMN IF NOT EXISTS "sourceFlowId" uuid,
      ADD COLUMN IF NOT EXISTS "installCount" integer NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS "reportCount" integer NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS "reviewNote" text,
      ADD COLUMN IF NOT EXISTS "pendingNodes" jsonb,
      ADD COLUMN IF NOT EXISTS "pendingEdges" jsonb,
      ADD COLUMN IF NOT EXISTS "pendingScanVerdict" jsonb,
      ADD COLUMN IF NOT EXISTS "pendingReviewStatus" "public"."template_review_status_enum",
      ADD COLUMN IF NOT EXISTS "approvedAt" timestamptz`);
    await q.query(`CREATE INDEX IF NOT EXISTS "ix_templates_review_status" ON "templates" ("reviewStatus")`);

    // CHECK swap: COMMUNITY rows carry the publishing org (provenance)
    await q.query(`ALTER TABLE "templates" DROP CONSTRAINT IF EXISTS "ck_template_scope_org_coherence"`);
    await q.query(`ALTER TABLE "templates" ADD CONSTRAINT "ck_template_scope_org_coherence" CHECK (
      ("scope" = 'PLATFORM' AND "organizationId" IS NULL)
      OR ("scope" IN ('ORG', 'COMMUNITY') AND "organizationId" IS NOT NULL))`);
    await q.query(`ALTER TABLE "templates" DROP CONSTRAINT IF EXISTS "ck_template_community_moderation"`);
    await q.query(`ALTER TABLE "templates" ADD CONSTRAINT "ck_template_community_moderation" CHECK (
      ("scope" = 'COMMUNITY' AND "reviewStatus" IS NOT NULL AND "publishedByUserId" IS NOT NULL AND "attribution" IS NOT NULL)
      OR ("scope" <> 'COMMUNITY' AND "reviewStatus" IS NULL AND "publishedByUserId" IS NULL AND "attribution" IS NULL))`);

    // template_reports
    await q.query(`CREATE TABLE IF NOT EXISTS "template_reports" (
      "reportId" uuid DEFAULT uuidv7() NOT NULL,
      "templateId" uuid NOT NULL,
      "reportedByUserId" uuid NOT NULL,
      "organizationId" uuid NOT NULL,
      "reason" "public"."template_report_reason_enum" NOT NULL,
      "note" text,
      "status" "public"."template_report_status_enum" NOT NULL DEFAULT 'OPEN',
      "resolvedByUserId" uuid,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "pk_template_reports" PRIMARY KEY ("reportId"),
      CONSTRAINT "fk_template_reports_template" FOREIGN KEY ("templateId") REFERENCES "templates"("templateId") ON DELETE CASCADE,
      CONSTRAINT "fk_template_reports_org" FOREIGN KEY ("organizationId") REFERENCES "organizations"("organizationId") ON DELETE CASCADE
    )`);
    await q.query(`CREATE UNIQUE INDEX IF NOT EXISTS "uq_template_reports_open_per_user"
      ON "template_reports" ("templateId", "reportedByUserId") WHERE "status" = 'OPEN'`);
    await q.query(`CREATE INDEX IF NOT EXISTS "ix_template_reports_template_status" ON "template_reports" ("templateId", "status")`);
    await q.query(`CREATE INDEX IF NOT EXISTS "IDX_template_reports_organizationId" ON "template_reports" ("organizationId")`);

    // template_ratings
    await q.query(`CREATE TABLE IF NOT EXISTS "template_ratings" (
      "ratingId" uuid DEFAULT uuidv7() NOT NULL,
      "templateId" uuid NOT NULL,
      "userId" uuid NOT NULL,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "pk_template_ratings" PRIMARY KEY ("ratingId"),
      CONSTRAINT "fk_template_ratings_template" FOREIGN KEY ("templateId") REFERENCES "templates"("templateId") ON DELETE CASCADE
    )`);
    await q.query(`CREATE UNIQUE INDEX IF NOT EXISTS "uq_template_ratings_user" ON "template_ratings" ("templateId", "userId")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "template_ratings"`);
    await q.query(`DROP TABLE IF EXISTS "template_reports"`);
    await q.query(`ALTER TABLE "templates" DROP CONSTRAINT IF EXISTS "ck_template_community_moderation"`);
    await q.query(`ALTER TABLE "templates"
      DROP COLUMN IF EXISTS "publishedByUserId", DROP COLUMN IF EXISTS "attribution",
      DROP COLUMN IF EXISTS "reviewStatus", DROP COLUMN IF EXISTS "scanVerdict",
      DROP COLUMN IF EXISTS "sourceFlowId", DROP COLUMN IF EXISTS "installCount",
      DROP COLUMN IF EXISTS "reportCount", DROP COLUMN IF EXISTS "reviewNote",
      DROP COLUMN IF EXISTS "pendingNodes", DROP COLUMN IF EXISTS "pendingEdges",
      DROP COLUMN IF EXISTS "pendingScanVerdict", DROP COLUMN IF EXISTS "pendingReviewStatus",
      DROP COLUMN IF EXISTS "approvedAt"`);
    await q.query(`ALTER TABLE "templates" DROP CONSTRAINT IF EXISTS "ck_template_scope_org_coherence"`);
    await q.query(`ALTER TABLE "templates" ADD CONSTRAINT "ck_template_scope_org_coherence" CHECK (
      ("scope" = 'PLATFORM' AND "organizationId" IS NULL) OR ("scope" = 'ORG' AND "organizationId" IS NOT NULL))`);
    await q.query(`DROP TYPE IF EXISTS "public"."template_report_status_enum"`);
    await q.query(`DROP TYPE IF EXISTS "public"."template_report_reason_enum"`);
    await q.query(`DROP TYPE IF EXISTS "public"."template_review_status_enum"`);
    await q.query(`DROP TYPE IF EXISTS "public"."template_attribution_enum"`);
  }
}
