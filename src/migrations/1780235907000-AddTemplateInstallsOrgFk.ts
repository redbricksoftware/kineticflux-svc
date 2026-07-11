import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * §12 review minor: add the missing organizations FK on template_installs so a
 * hard-deleted org's install-ledger rows cascade rather than orphan — schema
 * consistency with template_reports (`fk_template_reports_org`). Split from the
 * table-create migration (1780235906000) because that one already shipped
 * (migrations are forward-only).
 */
export class AddTemplateInstallsOrgFk1780235907000 implements MigrationInterface {
  name = 'AddTemplateInstallsOrgFk1780235907000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "template_installs" DROP CONSTRAINT IF EXISTS "fk_template_installs_org"`);
    await q.query(`ALTER TABLE "template_installs"
      ADD CONSTRAINT "fk_template_installs_org" FOREIGN KEY ("organizationId") REFERENCES "organizations"("organizationId") ON DELETE CASCADE`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "template_installs" DROP CONSTRAINT IF EXISTS "fk_template_installs_org"`);
  }
}
