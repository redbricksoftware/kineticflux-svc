import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * spec-2 §12 hardening: per-org install dedupe for COMMUNITY templates.
 * `template_installs` records one row per (template, org); the unique index
 * makes the `templates.installCount` increment idempotent per org, so the
 * counter means "distinct orgs that installed" and a client-supplied
 * `basedOnTemplateId` can no longer be replayed to inflate it.
 */
export class CreateTemplateInstalls1780235906000 implements MigrationInterface {
  name = 'CreateTemplateInstalls1780235906000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE IF NOT EXISTS "template_installs" (
      "installId" uuid DEFAULT uuidv7() NOT NULL,
      "templateId" uuid NOT NULL,
      "organizationId" uuid NOT NULL,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "pk_template_installs" PRIMARY KEY ("installId"),
      CONSTRAINT "fk_template_installs_template" FOREIGN KEY ("templateId") REFERENCES "templates"("templateId") ON DELETE CASCADE
    )`);
    await q.query(`CREATE UNIQUE INDEX IF NOT EXISTS "uq_template_installs_org" ON "template_installs" ("templateId", "organizationId")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "template_installs"`);
  }
}
