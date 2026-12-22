import { MigrationInterface, QueryRunner } from 'typeorm';
import { computeAdvisoryLockKey } from '../orgVault/utils/advisoryLock.util.js';

/**
 * What a key change of an organization vault needs to be continued by any svc
 * instance after the one that ran it has died (svc-074-03, svc-076-02,
 * svc-077-01), and the list of Vault KV paths to destroy (svc-076-03,
 * svc-077-03). See VaultHandoverService and SecretValuePurgeService.
 *
 * `secret_value_purges.organizationId` has no foreign key on purpose: a path
 * must be destroyed also after its organization is gone.
 *
 * `secret_refs.valueVersion` counts the values a secret has had, so that a write
 * that comes late does not replace a newer value (svc-919-02). Encrypting a
 * value or its key again does not count.
 *
 * THE TWO TRIGGERS (svc-919-03). During a deployment an earlier version of svc
 * runs next to this one. Its key change knows nothing of handovers and does not
 * see secrets written meanwhile, so these would be lost. Therefore the database
 * itself refuses every step of a key change
 *  - for which there is no handover to the same key,
 *  - that re-encrypts a secret but does not say that it follows these rules
 *    (`kf.vault_key_change`), or
 *  - that ends the change while a secret is still under the key before.
 * The earlier version gets an error at its first step and has changed nothing.
 */
export class CreateVaultHandoversAndSecretValuePurges1781290000000 implements MigrationInterface {
  name = 'CreateVaultHandoversAndSecretValuePurges1781290000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE IF NOT EXISTS "organization_vault_handovers" (
      "organizationId" uuid PRIMARY KEY REFERENCES "organizations"("organizationId") ON DELETE CASCADE,
      "toKekVersion" integer NOT NULL,
      "fromCanaryCiphertext" text NOT NULL,
      "toCanaryCiphertext" text NOT NULL,
      "sealedToken" text,
      "sealedFromKey" text,
      "returnTo" text,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "completedAt" timestamptz,
      "retiredAt" timestamptz
    )`);
    await queryRunner.query(`CREATE TABLE IF NOT EXISTS "secret_value_purges" (
      "vaultPath" text PRIMARY KEY,
      "organizationId" uuid NOT NULL,
      "createdAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_secret_value_purges_createdAt" ON "secret_value_purges" ("createdAt")`);

    await this.lockWithNoKeyChangeRunning(queryRunner);
    await queryRunner.query(`ALTER TABLE "secret_refs" ADD COLUMN IF NOT EXISTS "valueVersion" integer NOT NULL DEFAULT 0`);
    await queryRunner.query(`CREATE OR REPLACE FUNCTION "check_vault_key_change"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW."kekVersion" IS DISTINCT FROM OLD."kekVersion" OR NEW."canaryCiphertext" IS DISTINCT FROM OLD."canaryCiphertext" THEN
          IF NOT EXISTS (
            SELECT 1 FROM "organization_vault_handovers" h
             WHERE h."organizationId" = NEW."organizationId" AND h."toKekVersion" = NEW."kekVersion" AND h."toCanaryCiphertext" = NEW."canaryCiphertext" AND h."completedAt" IS NOT NULL
          ) THEN
            RAISE EXCEPTION 'VAULT_KEY_CHANGE_REFUSED: the key of organization % was not changed through a handover', NEW."organizationId";
          END IF;
          IF EXISTS (SELECT 1 FROM "secret_refs" r WHERE r."organizationId" = NEW."organizationId" AND r."migrationState" = 'PHASE2' AND r."kekVersion" < NEW."kekVersion") THEN
            RAISE EXCEPTION 'VAULT_KEY_CHANGE_REFUSED: organization % has secrets under the key before', NEW."organizationId";
          END IF;
        ELSIF NEW."pendingKekVersion" IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM "organization_vault_handovers" h
           WHERE h."organizationId" = NEW."organizationId" AND h."toKekVersion" = NEW."pendingKekVersion" AND h."toCanaryCiphertext" = NEW."pendingCanaryCiphertext" AND h."completedAt" IS NULL
        ) THEN
          RAISE EXCEPTION 'VAULT_KEY_CHANGE_REFUSED: the change of the key of organization % has no handover', NEW."organizationId";
        END IF;
        RETURN NEW;
      END $$`);
    await queryRunner.query(`CREATE OR REPLACE TRIGGER "TRG_organization_vaults_key_change" BEFORE UPDATE ON "organization_vaults" FOR EACH ROW
      WHEN (NEW."kekVersion" IS DISTINCT FROM OLD."kekVersion" OR NEW."canaryCiphertext" IS DISTINCT FROM OLD."canaryCiphertext"
         OR NEW."pendingKekVersion" IS DISTINCT FROM OLD."pendingKekVersion" OR NEW."pendingCanaryCiphertext" IS DISTINCT FROM OLD."pendingCanaryCiphertext")
      EXECUTE FUNCTION "check_vault_key_change"()`);
    await queryRunner.query(`CREATE OR REPLACE FUNCTION "check_secret_key_change"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF current_setting('kf.vault_key_change', true) IS DISTINCT FROM NEW."organizationId"::text THEN
          RAISE EXCEPTION 'VAULT_KEY_CHANGE_REFUSED: secret % was not re-encrypted through a handover', NEW."secretRefId";
        END IF;
        RETURN NEW;
      END $$`);
    // A new value goes to a new path, so on the same path only the key is another one.
    await queryRunner.query(`CREATE OR REPLACE TRIGGER "TRG_secret_refs_key_change" BEFORE UPDATE OF "kekVersion" ON "secret_refs" FOR EACH ROW
      WHEN (NEW."kekVersion" > OLD."kekVersion" AND NEW."vaultPath" = OLD."vaultPath")
      EXECUTE FUNCTION "check_secret_key_change"()`);
  }

  /**
   * Lock the tables of the vault, with no key change of an earlier version of svc
   * half-way: refusing the rest of it would lose the secrets that are under the
   * new key already, because only its process may know that key. Such a change
   * takes seconds and holds the rotation lock, so wait for that. After two
   * minutes the migration fails and can be repeated.
   */
  private async lockWithNoKeyChangeRunning(queryRunner: QueryRunner): Promise<void> {
    const [{ before }] = (await queryRunner.query(`SELECT current_setting('lock_timeout') AS "before"`)) as Array<{ before: string }>;
    await queryRunner.query(`SELECT set_config('lock_timeout', '2min', true)`);
    for (;;) {
      await queryRunner.query('SAVEPOINT "no_key_change"');
      await queryRunner.query('LOCK TABLE "organization_vaults", "secret_refs" IN SHARE ROW EXCLUSIVE MODE');
      const changing = (await queryRunner.query(`SELECT "organizationId" FROM "organization_vaults" WHERE "pendingKekVersion" IS NOT NULL`)) as Array<{ organizationId: string }>;
      const running: string[] = [];
      for (const { organizationId } of changing) {
        const key = computeAdvisoryLockKey(organizationId, 'rotation');
        const [{ free }] = (await queryRunner.query('SELECT pg_try_advisory_xact_lock($1) AS "free"', [key])) as Array<{ free: boolean }>;
        if (!free) running.push(key);
      }
      if (running.length === 0) break;
      // Gives the tables back, which the change needs to get to its end.
      await queryRunner.query('ROLLBACK TO SAVEPOINT "no_key_change"');
      for (const key of running) await queryRunner.query('SELECT pg_advisory_xact_lock($1)', [key]);
    }
    await queryRunner.query(`SELECT set_config('lock_timeout', $1, true)`, [before]);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TRIGGER IF EXISTS "TRG_secret_refs_key_change" ON "secret_refs"`);
    await queryRunner.query(`DROP FUNCTION IF EXISTS "check_secret_key_change"()`);
    await queryRunner.query(`DROP TRIGGER IF EXISTS "TRG_organization_vaults_key_change" ON "organization_vaults"`);
    await queryRunner.query(`DROP FUNCTION IF EXISTS "check_vault_key_change"()`);
    await queryRunner.query(`ALTER TABLE "secret_refs" DROP COLUMN IF EXISTS "valueVersion"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "secret_value_purges"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "organization_vault_handovers"`);
  }
}
