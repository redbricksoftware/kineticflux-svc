import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Strip the legacy `secret/data/` prefix from stored Vault paths so they hold
 * only the SUFFIX under the `secret/` KV v2 mount. The prefix is now added by
 * VaultClient at call time. See svc/src/secretRefs/services/vault.client.ts.
 *
 * Idempotent: only rows whose stored path begins with `secret/data/` are
 * rewritten. Tables touched:
 *   - secret_refs.vaultPath
 *   - assist_platform_configs.apiKeyVaultPath
 *
 * Pre-migration values look like `secret/data/orgs/<orgId>/<refId>`.
 * Post-migration values look like `orgs/<orgId>/<refId>`.
 */
export class NormalizeVaultPathsToSuffixOnly1779300000002 implements MigrationInterface {
  name = 'NormalizeVaultPathsToSuffixOnly1779300000002';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `/* @cross-org: normalize stored vaultPaths in all orgs */
       UPDATE "secret_refs"
       SET "vaultPath" = SUBSTRING("vaultPath" FROM LENGTH('secret/data/') + 1)
       WHERE "vaultPath" LIKE 'secret/data/%'`,
    );
    await queryRunner.query(
      `UPDATE "assist_platform_configs"
       SET "apiKeyVaultPath" = SUBSTRING("apiKeyVaultPath" FROM LENGTH('secret/data/') + 1)
       WHERE "apiKeyVaultPath" LIKE 'secret/data/%'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `/* @cross-org: restore legacy prefixed vaultPaths in all orgs */
       UPDATE "secret_refs"
       SET "vaultPath" = 'secret/data/' || "vaultPath"
       WHERE "vaultPath" NOT LIKE 'secret/data/%'`,
    );
    await queryRunner.query(
      `UPDATE "assist_platform_configs"
       SET "apiKeyVaultPath" = 'secret/data/' || "apiKeyVaultPath"
       WHERE "apiKeyVaultPath" IS NOT NULL AND "apiKeyVaultPath" NOT LIKE 'secret/data/%'`,
    );
  }
}
