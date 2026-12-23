import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { SecretAccessActionENUM, SecretAccessActorTypeENUM, SecretAccessLog, SecretAccessSourceENUM } from '@kineticflux/shared-dto';
import { SecretValuePurgeService } from '../../secretRefs/services/secretValuePurge.service.js';
import { VaultClient, VaultUnavailableException } from '../../secretRefs/services/vault.client.js';
import { decryptToken, decryptValue, openUnderKey, removeTransitLayer } from '../utils/envelope.util.js';
import { lockValues } from '../utils/advisoryLock.util.js';
import { OrgVaultUnsealService } from './orgVaultUnseal.service.js';

/** How many secrets one sweep looks at. */
const PORTION = 100;
const SWEEP_MS = 60_000;

interface SecretAtOldPath {
  secretRefId: string;
  organizationId: string;
  vaultPath: string;
  wrappedDek: string;
  kekVersion: number;
  transitKeyName: string;
}

/**
 * Takes encrypted secrets away from the paths that earlier versions of svc gave
 * them, `orgs/<organization>/<secret>` (svc-075-04). Those wrote every value to
 * the one path, and also the encrypted form over the plaintext, so that Vault may
 * still have the plaintext in an earlier version, which needs no key.
 *
 * The encrypted value is copied to a path of its own, and the old one goes on the
 * list of values to destroy as a whole, like every other that a secret leaves
 * (SecretValuePurgeService). So this ends by itself, it can be repeated at any
 * point, and the version in use is never touched.
 *
 * Only when the current version is decrypted with the key that the secret has. An
 * earlier svc that died between Vault and the database has left a version that
 * nobody can read, and the one below it is then the last copy.
 */
@Injectable()
export class OldSecretPathService {
  private readonly logger = new Logger(OldSecretPathService.name);
  /** Those that cannot be decrypted, to say so once. */
  private readonly reported = new Set<string>();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly vault: VaultClient,
    private readonly unseal: OrgVaultUnsealService,
    private readonly values: SecretValuePurgeService,
  ) {}

  /** One portion, of one organization or of all. Those of a locked vault, or in the middle of a key change, wait. In another order each time, so that none holds up the others. */
  async sweep(organizationId?: string, deadline = Date.now() + SWEEP_MS): Promise<void> {
    const secrets: SecretAtOldPath[] = await this.dataSource.query(
      `SELECT r."secretRefId", r."organizationId", r."vaultPath", r."wrappedDek", r."kekVersion", v."transitKeyName"
         FROM "secret_refs" r JOIN "organization_vaults" v ON v."organizationId" = r."organizationId" AND v."status" = 'ACTIVE' AND v."kekVersion" = r."kekVersion"
        WHERE r."migrationState" = 'PHASE2' AND r."wrappedDek" IS NOT NULL AND r."vaultPath" LIKE '%/' || r."secretRefId"::text AND ($1::uuid IS NULL OR r."organizationId" = $1)
        ORDER BY random() LIMIT ${PORTION}`,
      [organizationId ?? null],
    );
    let moved = 0;
    for (const secret of secrets) {
      if (Date.now() > deadline) break;
      try {
        if (await this.move(secret)) moved++;
      } catch (err) {
        this.logger.warn(`could not move secret ${secret.secretRefId} of org ${secret.organizationId} from its old path (will be retried): ${err instanceof Error ? err.message : String(err)}`);
        if (err instanceof VaultUnavailableException) break;
      }
    }
    if (moved > 0) this.logger.log(`moved ${moved} secret(s) from the paths of an earlier version`);
  }

  private async move(secret: SecretAtOldPath): Promise<boolean> {
    const { secretRefId, organizationId, vaultPath, wrappedDek, kekVersion } = secret;
    const kDerived = await this.unseal.ensureUnsealed(organizationId, kekVersion);
    if (!kDerived) return false; // nobody has unlocked it
    let copy: string | undefined;
    let done = false;
    try {
      const { value: encrypted, version } = await this.vault.kvReadVersion(vaultPath);
      const inner = await removeTransitLayer(this.vault, secret.transitKeyName, wrappedDek, await decryptToken(this.vault, organizationId));
      if (!isReadable(encrypted, inner, kDerived)) {
        if (!this.reported.has(secretRefId)) this.logger.error(`secret ${secretRefId} of org ${organizationId} cannot be decrypted: it stays at its old path with all its versions. Give it a new value.`);
        this.reported.add(secretRefId);
        return false;
      }
      const newPath = (copy = await this.values.reserve(organizationId));
      await this.vault.kvWriteVersion(newPath, encrypted);
      if ((await this.vault.kvReadVersion(newPath)).value !== encrypted) throw new Error('the copy does not read back');

      done = await this.dataSource.transaction(async (em) => {
        // The order of locks: advisoryLock.util.ts. The trigger on secret_refs takes the vault row too, but later.
        await em.query(`SELECT 1 FROM "organization_vaults" WHERE "organizationId" = $1 FOR SHARE`, [organizationId]);
        await lockValues(em, [secretRefId]);
        await this.values.allowMove(em, organizationId);
        // Not when it has got a new value or key meanwhile. An earlier svc at the same time stores those here too.
        const [{ n }]: Array<{ n: number }> = await em.query(
          `WITH u AS (UPDATE "secret_refs" SET "vaultPath" = $5, "pendingKvDestroyVersion" = NULL
             WHERE "secretRefId" = $1 AND "organizationId" = $2 AND "vaultPath" = $3 AND "wrappedDek" = $4 AND "migrationState" = 'PHASE2' RETURNING 1)
           SELECT count(*)::int AS n FROM u`,
          [secretRefId, organizationId, vaultPath, wrappedDek, newPath],
        );
        if (n === 0) return false;
        if (!(await this.values.claim(em, organizationId, newPath))) throw new Error('the new path was destroyed before it was used');
        // With a single version there never was a plaintext at the path.
        await this.values.discard(em, organizationId, vaultPath, version > 1);
        await em.insert(SecretAccessLog, {
          organizationId,
          secretRefId,
          actorType: SecretAccessActorTypeENUM.SYSTEM,
          actorId: 'migration-sweeper',
          action: SecretAccessActionENUM.WRITE,
          source: SecretAccessSourceENUM.SVC,
          succeeded: true,
          errorReason: 'moved-from-old-path',
        });
        return true;
      });
      return done;
    } finally {
      kDerived.fill(0);
      if (copy && !done) await this.values.abandon(organizationId, [copy]);
    }
  }
}

function isReadable(encrypted: string, inner: Buffer, kDerived: Buffer): boolean {
  let dek: Buffer | undefined;
  try {
    dek = openUnderKey(inner, kDerived);
    decryptValue(encrypted, dek);
    return true;
  } catch {
    return false;
  } finally {
    dek?.fill(0);
  }
}
