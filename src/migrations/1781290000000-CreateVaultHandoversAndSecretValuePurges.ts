import { MigrationInterface, QueryFailedError, QueryRunner } from 'typeorm';
import { computeAdvisoryLockKey } from '../orgVault/utils/advisoryLock.util.js';

/**
 * How long the application may have to wait behind this migration at a time, and how often it tries.
 * Shorter than Postgres's deadlock_timeout (1 s by default): in a deadlock this migration then gives
 * way and tries again, before Postgres ends a write of the application instead.
 */
const LOCK_WAIT = '800ms';
const LOCK_ATTEMPTS = 80;
const LOCK_PAUSE_MS = 1_000;
/** For a key change of an earlier version of svc to end. */
const KEY_CHANGE_WAIT = '2min';

/**
 * What a key change of an organization vault needs to be continued by any svc
 * instance after the one that ran it has died (svc-074-03, svc-076-02,
 * svc-077-01), and what it and other changes leave behind to be destroyed: Vault
 * KV paths (svc-076-03, svc-077-03) and versions of the KEK, each after a set
 * time (svc-919-05). See VaultHandoverService, SecretValuePurgeService and
 * KekRetirementService.
 *
 * `secret_value_purges.organizationId` has no foreign key on purpose: a path
 * must be destroyed also after its organization is gone.
 *
 * `secret_refs.valueVersion` counts the values a secret has had, so that a write
 * that comes late does not replace a newer value (svc-919-02). Encrypting a
 * value or its key again does not count.
 *
 * THE TRIGGERS (svc-919-03, svc-921-01, svc-928-01). During a deployment an earlier
 * version of svc runs next to this one. It knows nothing of handovers, writes a
 * new value to the path the secret has, and then stores the row as it had read
 * it. The database itself therefore refuses what would lose a secret; the
 * earlier version gets an error. For the vault, a key change
 *  - for which there is no handover to the same key, or
 *  - that ends while a secret is still under the key before.
 * For a secret,
 *  - another path, unless the writer says that it follows the rules of
 *    SecretValuePurgeService (`kf.secret_value_move`): it could be one that the
 *    secret has left and that is destroyed;
 *  - another key for the same value, unless the writer says that it follows
 *    those of a key change (`kf.vault_key_change`) and there is a handover to it;
 *  - the start of its migration, and any other way back from an encrypted value;
 *  - a key that is older than the one in use, which nobody has any more.
 * It counts a new value that the earlier version stores at the path the secret
 * has, and does not refuse it: that can be an OAuth token that exists nowhere
 * else (svc-930-01). That version reads the row, compares, and then writes only
 * the columns that differ. If the secret got another path between the two
 * statements, its key would stand next to that path, and no trigger can see it.
 * So the present version takes the lock that the earlier one holds meanwhile:
 * see THE ORDER OF LOCKS in orgVault/utils/advisoryLock.util.ts.
 * And a value whose secret is deleted, by whomever, is listed to be destroyed:
 * the earlier version destroys only what is at the path that it had read.
 */
export class CreateVaultHandoversAndSecretValuePurges1781290000000 implements MigrationInterface {
  name = 'CreateVaultHandoversAndSecretValuePurges1781290000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.lockTables(queryRunner, true);
    await queryRunner.query(`CREATE TABLE IF NOT EXISTS "organization_vault_handovers" (
      "organizationId" uuid PRIMARY KEY REFERENCES "organizations"("organizationId") ON DELETE CASCADE,
      "toKekVersion" integer NOT NULL,
      "fromCanaryCiphertext" text NOT NULL,
      "toCanaryCiphertext" text NOT NULL,
      "sealedToken" text,
      "sealedFromKey" text,
      "returnTo" text,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "completedAt" timestamptz
    )`);
    await queryRunner.query(`CREATE TABLE IF NOT EXISTS "organization_vault_kek_retirements" (
      "organizationId" uuid NOT NULL REFERENCES "organizations"("organizationId") ON DELETE CASCADE,
      "kekVersion" integer NOT NULL,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "destroyAfter" timestamptz NOT NULL,
      "checkedAt" timestamptz,
      PRIMARY KEY ("organizationId", "kekVersion")
    )`);
    await queryRunner.query(`CREATE TABLE IF NOT EXISTS "secret_value_purges" (
      "vaultPath" text PRIMARY KEY,
      "organizationId" uuid NOT NULL,
      "wasInUse" boolean NOT NULL DEFAULT true,
      "plaintext" boolean NOT NULL DEFAULT false,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "destroyAfter" timestamptz NOT NULL
    )`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_secret_value_purges_destroyAfter" ON "secret_value_purges" ("destroyAfter")`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_secret_value_purges_organizationId" ON "secret_value_purges" ("organizationId")`);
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

    await queryRunner.query(`CREATE OR REPLACE FUNCTION "check_secret_value_change"() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        in_use integer;
      BEGIN
        IF TG_OP = 'UPDATE' THEN
          IF NEW."vaultPath" IS DISTINCT FROM OLD."vaultPath" THEN
            IF current_setting('kf.secret_value_move', true) IS DISTINCT FROM NEW."organizationId"::text THEN
              RAISE EXCEPTION 'VAULT_KEY_CHANGE_REFUSED: secret % has its value at another path by now', NEW."secretRefId";
            END IF;
          ELSIF (NEW."migrationState" = 'MIGRATING' AND OLD."migrationState" <> 'MIGRATING') OR (NEW."migrationState" <> 'PHASE2' AND OLD."migrationState" = 'PHASE2') THEN
            RAISE EXCEPTION 'VAULT_KEY_CHANGE_REFUSED: secret % is not migrated at the path it has', NEW."secretRefId";
          ELSIF NEW."kekVersion" > OLD."kekVersion" THEN
            IF current_setting('kf.vault_key_change', true) IS DISTINCT FROM NEW."organizationId"::text OR NOT EXISTS (
              SELECT 1 FROM "organization_vault_handovers" h WHERE h."organizationId" = NEW."organizationId" AND h."toKekVersion" = NEW."kekVersion" AND h."completedAt" IS NULL
            ) THEN
              RAISE EXCEPTION 'VAULT_KEY_CHANGE_REFUSED: secret % was not re-encrypted through a handover', NEW."secretRefId";
            END IF;
          ELSIF NEW."wrappedDek" IS DISTINCT FROM OLD."wrappedDek" THEN
            -- A new value at the same path: that is how an earlier version of svc stores one.
            NEW."valueVersion" := OLD."valueVersion" + 1;
          END IF;
        END IF;
        IF NEW."migrationState" = 'PHASE2' THEN
          -- Held until the end of the transaction, so that no key change ends in between.
          SELECT v."kekVersion" INTO in_use FROM "organization_vaults" v WHERE v."organizationId" = NEW."organizationId" FOR SHARE;
          IF NEW."kekVersion" < in_use THEN
            RAISE EXCEPTION 'VAULT_KEY_CHANGE_REFUSED: secret % would be under a key of before the last key change', NEW."secretRefId";
          END IF;
        END IF;
        RETURN NEW;
      END $$`);
    await queryRunner.query(`CREATE OR REPLACE TRIGGER "TRG_secret_refs_value_change" BEFORE INSERT OR UPDATE OF "vaultPath", "wrappedDek", "kekVersion", "migrationState" ON "secret_refs" FOR EACH ROW
      EXECUTE FUNCTION "check_secret_value_change"()`);

    // The present version lists the value itself, with the time that is configured; this is for all others, and for what an organization takes with it.
    await queryRunner.query(`CREATE OR REPLACE FUNCTION "list_value_of_deleted_secret"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO "secret_value_purges" ("vaultPath", "organizationId", "plaintext", "destroyAfter")
        VALUES (OLD."vaultPath", OLD."organizationId", OLD."migrationState" <> 'PHASE2', now() + interval '7 days')
        ON CONFLICT ("vaultPath") DO NOTHING;
        RETURN NULL;
      END $$`);
    await queryRunner.query(`CREATE OR REPLACE TRIGGER "TRG_secret_refs_deleted" AFTER DELETE ON "secret_refs" FOR EACH ROW EXECUTE FUNCTION "list_value_of_deleted_secret"()`);
  }

  /**
   * Reverting destroys what is in the new tables, so it is refused as long as
   * something needs them (svc-921-04): the keys of a key change in progress,
   * without which its secrets are lost, and the lists of what must still be
   * destroyed, which nobody would find again.
   */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.lockTables(queryRunner, false);
    const [open] = (await queryRunner.query(`SELECT
        (SELECT count(*)::int FROM "organization_vaults" WHERE "pendingKekVersion" IS NOT NULL) AS "changes",
        (SELECT count(*)::int FROM "secret_value_purges") AS "values",
        (SELECT count(*)::int FROM "organization_vault_kek_retirements" k JOIN "organization_vaults" v ON v."organizationId" = k."organizationId" AND v."status" <> 'STRANDED' WHERE k."checkedAt" IS NULL) AS "keys"`)) as Array<{
      changes: number;
      values: number;
      keys: number;
    }>;
    if (open.changes > 0) throw new Error(`Not reverted: ${open.changes} organization vault(s) are in the middle of a key change, and their secrets would be lost. Complete or cancel it first.`);
    if (open.values > 0 || open.keys > 0) {
      throw new Error(`Not reverted: ${open.values} old secret value(s) and ${open.keys} old key version(s) still have to be destroyed. Let POST /organizations/:orgId/vault/destroy-old-data do it, or wait for the sweep.`);
    }
    await queryRunner.query(`DROP TRIGGER IF EXISTS "TRG_secret_refs_deleted" ON "secret_refs"`);
    await queryRunner.query(`DROP FUNCTION IF EXISTS "list_value_of_deleted_secret"()`);
    await queryRunner.query(`DROP TRIGGER IF EXISTS "TRG_secret_refs_value_change" ON "secret_refs"`);
    await queryRunner.query(`DROP FUNCTION IF EXISTS "check_secret_value_change"()`);
    await queryRunner.query(`DROP TRIGGER IF EXISTS "TRG_organization_vaults_key_change" ON "organization_vaults"`);
    await queryRunner.query(`DROP FUNCTION IF EXISTS "check_vault_key_change"()`);
    await queryRunner.query(`ALTER TABLE "secret_refs" DROP COLUMN IF EXISTS "valueVersion"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "secret_value_purges"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "organization_vault_kek_retirements"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "organization_vault_handovers"`);
  }

  /**
   * Take every lock this migration needs at once, in its final strength: taking a
   * stronger one later can deadlock with the application (svc-921-06). Whoever
   * waits for such a lock holds up everybody behind it, so wait for a short time
   * only, and try again.
   *
   * With `idle`, also wait until no earlier version of svc is half-way through a
   * key change: refusing the rest of it would lose the secrets that are under the
   * new key already, because only its process may know that key. Such a change
   * takes seconds and holds the rotation lock.
   */
  private async lockTables(queryRunner: QueryRunner, idle: boolean): Promise<void> {
    const setLockTimeout = (value: string) => queryRunner.query(`SELECT set_config('lock_timeout', $1, true)`, [value]);
    const [{ before }] = (await queryRunner.query(`SELECT current_setting('lock_timeout') AS "before"`)) as Array<{ before: string }>;
    for (let attempt = 1; ; attempt++) {
      await queryRunner.query('SAVEPOINT "lock_tables"');
      await setLockTimeout(LOCK_WAIT);
      try {
        // down() drops a table that refers to organizations, which needs the stronger lock: taken
        // here, for later LOCK_WAIT no longer applies.
        await queryRunner.query(`LOCK TABLE "organizations" IN ${idle ? 'SHARE ROW EXCLUSIVE' : 'ACCESS EXCLUSIVE'} MODE`);
        await queryRunner.query('LOCK TABLE "organization_vaults", "secret_refs" IN ACCESS EXCLUSIVE MODE');
      } catch (err) {
        const busy = err instanceof QueryFailedError && ['55P03', '40P01'].includes((err as QueryFailedError & { code?: string }).code ?? '');
        if (!busy || attempt === LOCK_ATTEMPTS) throw err;
        await queryRunner.query('ROLLBACK TO SAVEPOINT "lock_tables"');
        await new Promise((resolve) => setTimeout(resolve, LOCK_PAUSE_MS));
        continue;
      }
      const running = idle ? await this.runningKeyChanges(queryRunner) : [];
      if (running.length === 0) break;
      // Gives the tables back, which the change needs to get to its end.
      await queryRunner.query('ROLLBACK TO SAVEPOINT "lock_tables"');
      await setLockTimeout(KEY_CHANGE_WAIT);
      for (const key of running) await queryRunner.query('SELECT pg_advisory_xact_lock($1)', [key]);
    }
    await setLockTimeout(before);
  }

  /** The rotation locks of the changes that a process is working on. */
  private async runningKeyChanges(queryRunner: QueryRunner): Promise<string[]> {
    const changing = (await queryRunner.query(`SELECT "organizationId" FROM "organization_vaults" WHERE "pendingKekVersion" IS NOT NULL`)) as Array<{ organizationId: string }>;
    const running: string[] = [];
    for (const { organizationId } of changing) {
      const key = computeAdvisoryLockKey(organizationId, 'rotation');
      const [{ free }] = (await queryRunner.query('SELECT pg_try_advisory_xact_lock($1) AS "free"', [key])) as Array<{ free: boolean }>;
      if (!free) running.push(key);
    }
    return running;
  }
}
