import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * SVC-SEC-094 (W10.1) — org policy flag: ignore personal (user-level) BYO
 * Assist keys and always resolve Assist against the org/platform key.
 *
 * Assist resolution is user→org→platform, and that user-first precedence is
 * deliberate. The gap was that `assistMode = DISABLED` was the ONLY org-level
 * override: any FLOW_EDIT user could persist a keyless Ollama config at a
 * self-chosen `baseUrl` and it won unconditionally for any non-DISABLED org,
 * routing that org's flow/graph context to a user-controlled host and off its
 * model governance and cost metering. An org that wanted its own key enforced
 * had to turn Assist off for everyone.
 *
 * Lives on `organizations`, NOT on `assist_org_configs`, for the same reason
 * `assistMode` does: `assist_org_configs.provider`/`modelId` are NOT NULL, so
 * a PLATFORM_KEY org structurally cannot hold a row there — a policy flag that
 * cannot exist for the orgs it must govern is not a policy flag. Mirrors
 * `@kineticflux/shared-dto`'s `Organization.assistDisallowUserByoKey`.
 *
 * DEFAULT false is exactly today's behaviour, so every existing row is
 * unaffected and no backfill is needed.
 */
export class AddOrganizationsAssistDisallowUserByoKey1780530000000 implements MigrationInterface {
  name = 'AddOrganizationsAssistDisallowUserByoKey1780530000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "organizations" ADD COLUMN "assistDisallowUserByoKey" boolean NOT NULL DEFAULT false`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "organizations" DROP COLUMN "assistDisallowUserByoKey"`);
  }
}
