import type { MigrationInterface, QueryRunner } from 'typeorm';

export class SeedCommunityTemplatesDisclaimer1780235904000 implements MigrationInterface {
  name = 'SeedCommunityTemplatesDisclaimer1780235904000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`INSERT INTO "consent_notices"
      ("key", "title", "body", "version", "gateType", "featureKey", "ackMode", "minAckRole", "targetRoles", "frequency", "everyTimeTtlHours", "status")
      SELECT
        'community-templates-disclaimer',
        'Community templates are not vetted by Kinetic Flux',
        E'Community templates are published by other Kinetic Flux customers, **not** by Kinetic Flux.\n\n- Kinetic Flux does **not** review, test, or endorse community templates beyond an automated safety scan.\n- Review every node''s configuration before running an installed template.\n- Never enter credentials into fields you do not understand.\n- Report suspicious templates from the template''s menu.\n\nBy continuing you acknowledge that you use community templates at your own risk.',
        1, 'FEATURE', 'COMMUNITY_TEMPLATES', 'PER_USER', NULL, '[]'::jsonb, 'EVERY_TIME', 24, 'ACTIVE'
      WHERE NOT EXISTS (SELECT 1 FROM "consent_notices" WHERE "key" = 'community-templates-disclaimer')`);
  }

  public async down(q: QueryRunner): Promise<void> {
    // Keep acknowledgement history: archive instead of delete.
    await q.query(`UPDATE "consent_notices" SET "status" = 'ARCHIVED' WHERE "key" = 'community-templates-disclaimer'`);
  }
}
