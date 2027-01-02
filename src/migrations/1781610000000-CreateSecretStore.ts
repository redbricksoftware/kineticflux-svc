import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The built-in secret store, and which store an installation uses. See
 * BuiltinSecretStore and SecretStoreSession.
 *
 * `secret_store` has one row, made by the first start of svc. An installation that
 * has secrets by now has them in Vault, because there was nothing else, and gets
 * the row here.
 *
 * Everything in `wrappedKey` and `sealed` is encrypted, with the version of the
 * format in the first byte. An organization is not a foreign key on purpose: what
 * it has left must be destroyed also after it is gone (`secret_value_purges`).
 */
export class CreateSecretStore1781610000000 implements MigrationInterface {
  name = 'CreateSecretStore1781610000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "secret_store" (
        "only" boolean PRIMARY KEY DEFAULT true CHECK ("only"),
        "store" text NOT NULL CHECK ("store" IN ('vault', 'builtin')),
        -- Of the master key that the data keys are wrapped with. Null while the built-in store was never used.
        "masterKeyId" text,
        "since" timestamptz NOT NULL DEFAULT now()
      );
      -- What the store that is not in use still has: a copy that was not finished, or what was there before a move.
      CREATE TABLE "secret_store_leftovers" (
        "store" text NOT NULL CHECK ("store" IN ('vault', 'builtin')),
        "path" text NOT NULL,
        PRIMARY KEY ("store", "path")
      );

      CREATE TABLE "secret_store_data_keys" (
        "dataKeyId" uuid PRIMARY KEY,
        -- Null: of the platform.
        "organizationId" uuid UNIQUE NULLS NOT DISTINCT,
        "masterKeyId" text NOT NULL,
        "wrappedKey" bytea NOT NULL,
        "createdAt" timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE "secret_store_paths" (
        "path" text PRIMARY KEY,
        "currentVersion" integer NOT NULL DEFAULT 0
      );
      CREATE TABLE "secret_store_values" (
        "path" text NOT NULL REFERENCES "secret_store_paths"("path") ON DELETE CASCADE,
        "version" integer NOT NULL,
        "dataKeyId" uuid NOT NULL REFERENCES "secret_store_data_keys"("dataKeyId"),
        -- Null when it was destroyed.
        "sealed" bytea,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "deletedAt" timestamptz,
        PRIMARY KEY ("path", "version")
      );
      CREATE TABLE "secret_store_keys" (
        "name" text PRIMARY KEY,
        "minDecryptionVersion" integer NOT NULL DEFAULT 1
      );
      CREATE TABLE "secret_store_key_versions" (
        "name" text NOT NULL REFERENCES "secret_store_keys"("name") ON DELETE CASCADE,
        "version" integer NOT NULL,
        "dataKeyId" uuid NOT NULL REFERENCES "secret_store_data_keys"("dataKeyId"),
        "sealed" bytea NOT NULL,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY ("name", "version")
      )`);
    // Nobody but svc. The runner and the reaper have no rights on any table; this is against default privileges that an administrator may have set.
    await queryRunner.query(`REVOKE ALL ON "secret_store", "secret_store_leftovers", "secret_store_data_keys", "secret_store_paths", "secret_store_values", "secret_store_keys", "secret_store_key_versions" FROM PUBLIC, "kf_runner", "kf_reaper"`);
    await queryRunner.query(`
      INSERT INTO "secret_store" ("store") SELECT 'vault'
       WHERE EXISTS (SELECT 1 FROM "secret_refs") OR EXISTS (SELECT 1 FROM "secret_value_purges")
          OR EXISTS (SELECT 1 FROM "organization_vaults" WHERE "status" <> 'UNINITIALIZED')
          OR EXISTS (SELECT 1 FROM "connector_oauth_apps" WHERE "credentialsVaultPath" IS NOT NULL)
          OR EXISTS (SELECT 1 FROM "assist_platform_configs" WHERE "apiKeyVaultPath" IS NOT NULL)`);
  }

  /** Refused while the store has something: nobody could bring it back. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    const [{ used }] = (await queryRunner.query(`SELECT EXISTS (SELECT 1 FROM "secret_store_paths") OR EXISTS (SELECT 1 FROM "secret_store_keys") AS "used"`)) as Array<{ used: boolean }>;
    if (used) throw new Error('Not reverted: the built-in secret store has secrets, and they would be lost. Move them to Vault first, and then delete them here: see "Where secrets are stored" in the README.');
    await queryRunner.query(`DROP TABLE "secret_store_key_versions", "secret_store_keys", "secret_store_values", "secret_store_paths", "secret_store_data_keys", "secret_store_leftovers", "secret_store"`);
  }
}
