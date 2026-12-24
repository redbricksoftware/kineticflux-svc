import { setTimeout as sleep } from 'node:timers/promises';
import { BadRequestException, ConflictException, Injectable, InternalServerErrorException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { ConnectorOauthApp, SecretAccessActorTypeENUM, SecretAccessSourceENUM, uuidv7, type ConnectorOauthAppViewDTO, type UpsertConnectorOauthAppDTO } from '@kineticflux/shared-dto';
import { IsNull, Not, Repository, type DeepPartial, type EntityManager } from 'typeorm';
import type { AccessContext } from '../../secretRefs/services/vault.client.js';
import { VaultClient, VaultOperationError } from '../../secretRefs/services/vault.client.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { getConnectorAppRecord } from '../connectorAppConfig.store.js';

/**
 * Vendor slugs address a Vault KV path and are chosen by a platform admin, so
 * the character set is pinned rather than sanitised: lowercase alnum plus
 * `_`/`-`, no dots and no slashes, which makes a `..` traversal segment or a
 * nested path unrepresentable.
 */
const VENDOR_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** The three fields that live in Vault, never in the row. */
const SECRET_FIELDS = ['clientId', 'clientSecret', 'signingSecret'] as const;

/**
 * Every field an upsert body may change, in a FIXED order. `changedFields` is
 * built by filtering this list rather than from `Object.keys(body)` so the
 * emitted payload (which lands in platform_audit_logs) can never echo an
 * unexpected caller-supplied key, and its order is deterministic.
 */
const CHANGEABLE_FIELDS = ['clientId', 'clientSecret', 'signingSecret', 'redirectUri', 'config', 'enabled'] as const;

const MAX_ATTEMPTS = 5;

/** How long a change waits for another one. Longer than what a Vault that does not answer costs. */
const TURN_WAIT_MS = 12_000;
const TURN_RETRY_MS = 50;

/** What a change of the secrets did in Vault, as long as its row is not saved. */
interface UnsavedSecrets {
  blob: CredentialBlob;
  version: number;
  /** Whether Vault has said so. It can also have made the change and not have answered in time. */
  confirmed: boolean;
  /** What was there before, or null for a registration that is new. */
  previous: CredentialBlob | null;
  changedFields: string[];
  /** The row as it was then. Whoever saves the registration afterwards changes it. */
  rowState: string;
}

const rowStateOf = (row: ConnectorOauthApp | null): string => JSON.stringify([row?.standardFields?.updatedDate ?? null, row?.standardFields?.deletedDate ?? null]);

/** All versions up to this one. Vault passes over those that it no longer has. */
const versionsUpTo = (version: number): number[] => Array.from({ length: version }, (_, index) => index + 1);

type SecretField = (typeof SECRET_FIELDS)[number];

/** The Vault blob for one vendor: `{clientId, clientSecret, signingSecret}`. */
type CredentialBlob = Partial<Record<SecretField, string>>;

/** Vault KV suffix for a vendor. `VaultClient` adds the `secret/data/` prefix. */
export function connectorAppVaultPath(vendor: string): string {
  return `connector-apps/${vendor}`;
}

/**
 * Admin CRUD for the platform's connector OAuth-app registrations — one row per
 * vendor per deployment, NO organizationId.
 *
 * Secrets never touch the row: `clientId`/`clientSecret`/`signingSecret` live in
 * a single Vault blob at `connector-apps/<vendor>`, and the row keeps only the
 * pointer plus non-secret deployment config. Reads report secret PRESENCE
 * (`hasClientSecret` / `hasSigningSecret`) and never the values.
 *
 * Mutations emit `connector_app.updated` / `connector_app.deleted`, which
 * `ConnectorAppConfigService` consumes to refresh the process-local snapshot
 * the connector `envOr` chokepoint reads.
 */
@Injectable()
export class ConnectorOauthAppService {
  private readonly logger = new Logger(ConnectorOauthAppService.name);

  /** Whether a change is under way in this process. */
  private busy = false;

  constructor(
    @InjectRepository(ConnectorOauthApp) private readonly repo: Repository<ConnectorOauthApp>,
    @InjectRepository(ConnectorOauthApp, 'read') private readonly repoRead: Repository<ConnectorOauthApp>,
    private readonly vault: VaultClient,
    private readonly events: KFEventEmitterV2,
  ) {}

  async listViews(): Promise<ConnectorOauthAppViewDTO[]> {
    // Platform table — no organizationId to scope by; soft-deleted rows are
    // excluded by TypeORM's @DeleteDateColumn handling.
    const rows = await this.repoRead.find({ order: { vendor: 'ASC' } });
    // Credential PRESENCE comes from the snapshot this process already loaded,
    // not from a fresh Vault read per row: a list render must not cost N Vault
    // round-trips (or N secret_access_logs rows) to compute two booleans.
    return rows.map((row) => this.toView(row, getConnectorAppRecord(row.vendor)));
  }

  /**
   * Create-or-update one vendor's registration. PATCH semantics: only the fields
   * present in `body` change.
   *
   * Ordering mirrors `AssistConfigService.updatePlatformConfig` — validate, then
   * write Vault, then save the row. The path is that of the live row, so when
   * the save fails the old secrets go back (`undoVaultWrite`); the reverse order
   * would leave the row pointing at a path holding stale or absent credentials,
   * which is the worse failure.
   *
   * Administrators take turns per vendor (`inTurn`), so none works with a row or secrets that
   * another one is changing. Both writes to Vault name the version they follow as well, should
   * the lock be lost with its connection (svc-1008-06).
   */
  async upsert(vendor: string, actorUserId: string, body: UpsertConnectorOauthAppDTO): Promise<ConnectorOauthAppViewDTO> {
    const slug = this.normalizeVendor(vendor);
    // IsOptional lets null through, and the column takes none: the save would fail after Vault has the new secret.
    if (body.enabled === null) throw new BadRequestException('enabled must be a boolean value');
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      let unsaved: UnsavedSecrets | undefined;
      const saved = await this.inTurn(slug, (em) => this.upsertFromStored(em, slug, actorUserId, body, (secrets) => (unsaved = secrets))).catch(async (err: unknown) => {
        if (unsaved) await this.undoVaultWrite(slug, unsaved, actorUserId);
        throw err;
      });
      if (!saved) continue;

      // Field NAMES only. This payload is durably audited and fans out to every
      // in-process listener, so a secret VALUE here would be a permanent leak.
      //
      // Emitted even when `changedFields` is empty. The write happened — the row
      // was saved and any submitted blob was written — so the snapshot listener
      // must still reload, and an admin's no-op attempt is itself worth auditing.
      // An empty list is the honest report of that attempt, not a reason to go
      // silent about it.
      this.events.emit('connector_app.updated', { vendor: slug, changedFields: [...saved.changedFields], actorUserId });

      // When this call wrote Vault, the merged blob is authoritative and the
      // snapshot is not (its reload is triggered by the event above but is not
      // awaited) — reporting from the snapshot would show the admin
      // `hasClientSecret: false` for the secret they just saved.
      return this.toView(saved.row, saved.blob ?? getConnectorAppRecord(slug));
    }
    throw new ConflictException({ code: 'CONNECTOR_APP_CHANGED', message: `The registration of ${slug} is being changed by somebody else. Nothing was saved. Try again.` });
  }

  /**
   * Runs `work` in a transaction while nobody else, here or in another process, changes the
   * registration of this vendor. Who waits holds no connection of the pool, and one process makes
   * one change at a time: `work` waits for Vault, which writes its access log over a second
   * connection. A Vault that does not answer ends `work` with its own 503.
   */
  private async inTurn<T>(vendor: string, work: (em: EntityManager) => Promise<T>): Promise<T> {
    for (const giveUpAt = Date.now() + TURN_WAIT_MS; Date.now() < giveUpAt; await sleep(TURN_RETRY_MS)) {
      if (this.busy) continue;
      this.busy = true;
      try {
        const done = await this.repo.manager.transaction(async (em) => {
          const [{ mine }] = await em.query<[{ mine: boolean }]>('SELECT pg_try_advisory_xact_lock(hashtextextended($1::text, 0::bigint)) AS mine', [`connector-app:${vendor}`]);
          return mine ? { result: await work(em) } : null;
        });
        if (done) return done.result;
      } finally {
        this.busy = false;
      }
    }
    throw new ServiceUnavailableException({ code: 'CONNECTOR_APP_BUSY', message: `Another change of a connector app has not ended yet. Nothing was changed for ${vendor}. Try again.` });
  }

  /** Null when somebody else stored secrets after this had read them. */
  private async upsertFromStored(
    em: EntityManager,
    slug: string,
    actorUserId: string,
    body: UpsertConnectorOauthAppDTO,
    onSecretsWritten: (secrets: UnsavedSecrets) => void,
  ): Promise<{ row: ConnectorOauthApp; blob: CredentialBlob | undefined; changedFields: string[] } | null> {
    const apps = em.getRepository(ConnectorOauthApp);
    const submitted = SECRET_FIELDS.filter((field) => body[field] !== undefined);

    // `withDeleted` is load-bearing: the unique index on `vendor` is NOT
    // partial, so a soft-deleted row still owns the slot. Without it a
    // re-create after a delete would INSERT a second row and hit a 23505.
    const row = await apps.findOne({ where: { vendor: slug }, withDeleted: true });
    const wasDeleted = Boolean(row?.standardFields?.deletedDate);
    // A re-create reuses the row's identity but NOT its content: `remove()`
    // purged the Vault blob, and the deleted row's config is not what the admin
    // is re-registering. Defaults, not leftovers.
    const prior = wasDeleted ? undefined : row;

    // Undefined when this upsert touched no secret — a row-only change must not
    // cost a Vault round-trip (nor a secret_access_logs row).
    let blob: CredentialBlob | undefined;
    // What the secrets were BEFORE this call, for the changed-field diff below.
    let priorBlob: CredentialBlob = {};
    if (submitted.length > 0) {
      const path = connectorAppVaultPath(slug);
      // Read-modify-write: the three secrets share ONE blob, so rotating just
      // the signing secret must carry the existing clientId/clientSecret
      // forward. Without a row, what is there is left over from another one.
      const stored = await this.vault.readWithVersion(path, this.userCtx(actorUserId));
      // Without a value the row predates its Vault blob (or a dev-vault reset wiped it): an empty
      // blob is the correct starting point. Any fault ABORTS — overlaying the body onto `{}`
      // would silently DESTROY the secrets the failed read did not return.
      if (prior?.credentialsVaultPath && stored.value !== null) priorBlob = this.parseBlob(stored.value);
      blob = { ...priorBlob };
      for (const field of submitted) blob[field] = body[field];
      // Written even when every submitted value matches what is already stored.
      // The diff below decides what to REPORT; it must not decide what to
      // store, or a blob that drifted out of band (edited straight in Vault)
      // could never be repaired by re-submitting the correct values.
      const unsaved: UnsavedSecrets = {
        blob,
        version: stored.version + 1,
        confirmed: false,
        previous: prior?.credentialsVaultPath ? priorBlob : null,
        changedFields: this.diffChangedFields(body, prior, priorBlob).filter((field) => submitted.some((secret) => secret === field)),
        rowState: rowStateOf(row),
      };
      onSecretsWritten(unsaved);
      const written = await this.vault.writeAtVersion(path, JSON.stringify(blob), stored.version, this.userCtx(actorUserId));
      if (written === null) return null;
      onSecretsWritten({ ...unsaved, version: written, confirmed: true });
    }

    const changedFields = this.diffChangedFields(body, prior, priorBlob);

    // Every mutable column listed explicitly rather than spreading `row`: the
    // spread would carry `standardFields.deletedDate` back into the UPDATE and
    // re-delete the row that the restore below un-deletes.
    const next: DeepPartial<ConnectorOauthApp> = {
      connectorOauthAppId: row?.connectorOauthAppId ?? uuidv7(),
      vendor: slug,
      credentialsVaultPath: blob ? connectorAppVaultPath(slug) : (prior?.credentialsVaultPath ?? null),
      redirectUri: body.redirectUri !== undefined ? body.redirectUri : (prior?.redirectUri ?? null),
      config: body.config !== undefined ? body.config : (prior?.config ?? null),
      enabled: body.enabled !== undefined ? body.enabled : (prior?.enabled ?? true),
      updatedByUserId: actorUserId,
      // Stamped explicitly instead of left to @UpdateDateColumn, for TWO reasons
      // that a mocked repository cannot show (see connector-apps.e2e-spec.ts,
      // which is what caught both):
      //
      //  1. A pure secret rotation changes NO column here — the secrets live in
      //     Vault — so `save()` computes an empty diff and skips the UPDATE
      //     entirely, leaving updatedDate at its original value. That value is
      //     precisely what `ConnectorAppConfigService`'s `vaultReadMarks`
      //     compares to decide whether to re-read Vault, so an unbumped row
      //     means a rotated credential is NEVER picked up by the snapshot:
      //     not on the next 60s sweep, not ever, until svc restarts.
      //  2. `save()` echoes back the object it was handed, so a field TypeORM
      //     alone would have populated is absent from the returned entity and
      //     the view's `updatedAt` comes out null on every upsert.
      //
      // TypeORM does NOT exclude update-date columns from its change detection,
      // so this value both makes the row dirty and is the value written — which
      // is why the view below can report it without a re-read.
      standardFields: { updatedDate: new Date() },
    };

    // The restore and the save are ONE transaction. Split apart, a failed save
    // would leave the vendor live again — un-deleted, carrying its pre-delete
    // config, pointing at the blob written above — with no
    // `connector_app.updated` event and no audit row, and T3's TTL sweep would
    // start serving those partial credentials through the envOr chokepoint.
    // The restore must come FIRST: TypeORM decides insert-vs-update from the
    // row it can see, and a soft-deleted row is invisible to that check.
    if (wasDeleted) await apps.restore({ vendor: slug });
    return { row: await apps.save(next), blob, changedFields };
  }

  /**
   * The row was not saved, but Vault has the new secrets. Without this, a pod that
   * restarts would use them while the others use the old ones, and a retry would
   * report that nothing changed. When Vault refuses, the change is there, so it is
   * reported. When somebody else has saved the registration since, theirs stays (svc-1008-06),
   * also when it is the same form sent twice, and what they took over from this change is reported.
   * A write that Vault did not confirm can have been made all the same, or be made later.
   * What a first registration leaves gets a deleted row, so that the daily job finds it.
   */
  private async undoVaultWrite(vendor: string, own: UnsavedSecrets, actorUserId: string): Promise<void> {
    const path = connectorAppVaultPath(vendor);
    const ctx = this.userCtx(actorUserId);
    const { previous, changedFields } = own;
    try {
      const kept = await this.inTurn(vendor, async (em) => {
        const row = await em.getRepository(ConnectorOauthApp).findOne({ where: { vendor }, withDeleted: true });
        const isSavedSince = rowStateOf(row) !== own.rowState;
        const isLive = row !== null && !row.standardFields?.deletedDate;
        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
          const { value, version } = await this.vault.readWithVersion(path, ctx);
          // Not made, or not yet: another value uses up the version, so that it cannot be made later either.
          const isMissing = version < own.version;
          const isOwn = version === own.version && (own.confirmed || value === JSON.stringify(own.blob));
          if (isSavedSince || (!isMissing && !isOwn)) {
            const current = value === null ? {} : this.parseBlob(value);
            return isMissing || !isLive ? [] : SECRET_FIELDS.filter((field) => changedFields.includes(field) && current[field] === own.blob[field]);
          }
          const written = await this.vault.writeAtVersion(path, JSON.stringify(previous ?? {}), version, ctx);
          if (written === null) continue; // the late one was made just now
          // Without the path, the numbers would begin again, and a late write would fit.
          if (!previous) await this.destroyAll(path, written, ctx, !isMissing);
          return null;
        }
        throw new Error('they change all the time');
      });
      if (!kept) return;
      this.logger.warn(`The registration of ${vendor} was not saved, and somebody else has saved it since: theirs stays`);
      if (kept.length > 0) this.events.emit('connector_app.updated', { vendor, changedFields: kept, actorUserId });
    } catch (err) {
      if (!previous) return this.leaveToDailyPurge(vendor, actorUserId, err);
      this.logger.error(`The registration of ${vendor} was not saved, but its secrets in Vault ${own.confirmed ? 'are' : 'may be'} the new ones: ${err instanceof Error ? err.message : String(err)}`);
      this.events.emit('connector_app.updated', { vendor, changedFields, actorUserId });
    }
  }

  /** A first registration was not saved, and Vault may still have its secrets. No row names their path, so a deleted one is made. */
  private async leaveToDailyPurge(vendor: string, actorUserId: string, reason: unknown): Promise<void> {
    const why = reason instanceof Error ? reason.message : String(reason);
    try {
      await this.inTurn(vendor, async (em) => {
        const apps = em.getRepository(ConnectorOauthApp);
        const row = await apps.findOne({ where: { vendor }, withDeleted: true });
        if (row && !row.standardFields?.deletedDate) return;
        const deleted = { credentialsVaultPath: connectorAppVaultPath(vendor), updatedByUserId: actorUserId, standardFields: { deletedDate: new Date() } };
        if (row) await apps.update({ vendor }, deleted);
        else await apps.save({ ...deleted, connectorOauthAppId: uuidv7(), vendor, enabled: false });
      });
      this.logger.error(`The registration of ${vendor} was not saved, and what it may have left in Vault could not be destroyed; it is tried again every day: ${why}`);
    } catch (err) {
      this.logger.error(`The registration of ${vendor} was not saved, and what it may have left in Vault could not be destroyed. Delete the registration of ${vendor} to remove it: ${why}; ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Destroys the versions up to this one. The policy of an older deployment does not allow that: then the
   * path goes as a whole, as before. Only for who has the turn and has seen no live row.
   */
  private async destroyAll(path: string, version: number, ctx: AccessContext, mayRemovePath: boolean): Promise<void> {
    try {
      await this.vault.destroyVersions(path, versionsUpTo(version), ctx);
    } catch (err) {
      if (!mayRemovePath || !(err instanceof VaultOperationError) || err.vaultStatus !== 403) throw err;
      this.logger.warn('The policy of svc in Vault does not allow to destroy versions of secret/connector-apps, so the path is removed. Install vault/svc-policy.hcl of this version');
      await this.vault.kvDeleteMetadata(path, ctx);
    }
  }

  /**
   * The fields whose SUBMITTED value actually differs from what is stored.
   *
   * Presence in the body is not change. `changedFields` is durably audited and
   * is the only record of WHAT an admin altered, so deriving it from presence
   * makes every re-submission indistinguishable from a real edit — a seed
   * script re-run against an already-configured deployment (the concrete case)
   * writes an audit row claiming the client secret was rotated when nothing
   * moved, which is exactly the evidence an investigator would rely on to date
   * a compromise.
   *
   * Secrets diff against the prior Vault blob, so re-submitting the SAME secret
   * reports no change. That is the honest answer: the stored credential is
   * identical either way, and the write still happens regardless (see `upsert`).
   *
   * On a create — or a re-create after a delete, where `prior` is deliberately
   * undefined because the deleted row's content is not what is being registered
   * — there is no previous value, so every field the body carries is new.
   */
  private diffChangedFields(body: UpsertConnectorOauthAppDTO, prior: ConnectorOauthApp | null | undefined, priorBlob: CredentialBlob): string[] {
    return CHANGEABLE_FIELDS.filter((field) => {
      if (body[field] === undefined) return false;
      if (!prior) return true;
      switch (field) {
        case 'clientId':
        case 'clientSecret':
        case 'signingSecret':
          return body[field] !== priorBlob[field];
        case 'redirectUri':
          return body.redirectUri !== (prior.redirectUri ?? undefined);
        case 'enabled':
          return body.enabled !== prior.enabled;
        case 'config':
          // Structural compare over a jsonb column. Key ORDER counts as a
          // difference, so a reordered-but-equivalent config over-reports —
          // the safe direction for an audit trail, which must never claim a
          // real change did not happen.
          return JSON.stringify(body.config) !== JSON.stringify(prior.config ?? undefined);
      }
    });
  }

  /**
   * Delete one vendor's registration. Idempotent: a vendor with no row still
   * purges the Vault path, so credentials orphaned by an earlier partial delete
   * can be cleaned up.
   */
  async remove(vendor: string, actorUserId: string): Promise<void> {
    const slug = this.normalizeVendor(vendor);

    await this.inTurn(slug, (em) => em.getRepository(ConnectorOauthApp).softDelete({ vendor: slug }));

    // Best-effort, and AFTER the row is committed: a purge failure must leave un-GC'd
    // Vault material rather than a live row pointing at destroyed credentials.
    // Who has registered the vendor again since keeps the new secrets (svc-1008-06).
    await this.purgeIfDeleted(slug, actorUserId, () => true);

    // Emitted unconditionally, including when no row matched: the Vault purge
    // above is destructive on its own (it can remove an orphaned blob), so the
    // attempt is audit-worthy whether or not a row was there to soft-delete.
    this.events.emit('connector_app.deleted', { vendor: slug, actorUserId });
  }

  /** Of those whose purge failed, or whose server stopped before it, the row still names the path. */
  @Cron(CronExpression.EVERY_DAY_AT_4AM, { name: 'connector-app-purge' })
  async purgeDeleted(): Promise<void> {
    try {
      const deleted = await this.repo.find({ where: { credentialsVaultPath: Not(IsNull()), standardFields: { deletedDate: Not(IsNull()) } }, withDeleted: true });
      for (const { vendor } of deleted) {
        // A database from a backup, or of another environment, can lack a registration that Vault has.
        await this.purgeIfDeleted(vendor, 'connector-app-purge', (row, writtenAt) => Boolean(row?.standardFields.deletedDate && writtenAt && writtenAt <= row.standardFields.deletedDate));
      }
    } catch (err) {
      this.logger.error(`Deleted connector apps could not be looked for: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Destroys the versions that are there now, and not the path: if Vault carries that out late, it
   * does not touch a registration made since, and the numbers go on, so that a late write fails too.
   */
  private async purgeIfDeleted(vendor: string, actorId: string, isOfDeleted: (row: ConnectorOauthApp | null, writtenAt: Date | null) => boolean): Promise<void> {
    await this.inTurn(vendor, async (em) => {
      const apps = em.getRepository(ConnectorOauthApp);
      const row = await apps.findOne({ where: { vendor }, withDeleted: true });
      if (row && !row.standardFields?.deletedDate) return;
      const path = connectorAppVaultPath(vendor);
      const ctx = this.systemCtx(actorId);
      const { value, version, writtenAt } = await this.vault.readWithVersion(path, ctx);
      // `{}` is what the undo of a first registration has written.
      if (value !== null && value !== '{}' && !isOfDeleted(row, writtenAt)) {
        this.logger.warn(`The secrets of the deleted connector app ${vendor} were stored after it was deleted, so they stay in Vault. Register it again, or delete it again`);
        return;
      }
      if (version > 0) await this.destroyAll(path, version, ctx, true);
      await apps.update({ vendor }, { credentialsVaultPath: null });
    }).catch((err: unknown) => {
      this.logger.error(`The secrets of the deleted connector app ${vendor} could not be removed from Vault; it is tried again every day: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  private normalizeVendor(vendor: string): string {
    const slug = typeof vendor === 'string' ? vendor.toLowerCase() : '';
    if (!VENDOR_PATTERN.test(slug)) {
      // Deliberately does NOT echo the input: it is caller-controlled and this
      // message reaches logs and the HTTP response.
      throw new BadRequestException(`vendor must match ${VENDOR_PATTERN.source}`);
    }
    return slug;
  }

  private parseBlob(raw: string): CredentialBlob {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // NEVER surface V8's SyntaxError message: it embeds a window of the INPUT,
      // and here the input IS the credential blob. Logger redaction is key-based
      // and cannot scrub a message string. Fixed text only.
      throw new InternalServerErrorException('stored credential blob is not valid JSON');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new InternalServerErrorException('stored credential blob is not a JSON object');
    }

    const source = parsed as Record<string, unknown>;
    const blob: CredentialBlob = {};
    for (const field of SECRET_FIELDS) {
      const value = source[field];
      if (typeof value === 'string') blob[field] = value;
    }
    return blob;
  }

  private toView(row: ConnectorOauthApp, creds: CredentialBlob | undefined): ConnectorOauthAppViewDTO {
    return {
      vendor: row.vendor,
      // clientId is not a secret, but it lives in the same Vault blob.
      clientId: creds?.clientId ?? null,
      redirectUri: row.redirectUri ?? null,
      config: row.config ?? null,
      enabled: row.enabled,
      hasClientSecret: Boolean(creds?.clientSecret),
      hasSigningSecret: Boolean(creds?.signingSecret),
      updatedAt: row.standardFields?.updatedDate ?? null,
      updatedByUserId: row.updatedByUserId ?? null,
    };
  }

  /** These rows have no owning organization, so every access is platform-scope. */
  private userCtx(actorUserId: string): AccessContext {
    return { organizationId: null, actorType: SecretAccessActorTypeENUM.USER, actorId: actorUserId, source: SecretAccessSourceENUM.SVC };
  }

  /** The post-delete purge is cleanup the service performs on the admin's behalf. */
  private systemCtx(actorUserId: string): AccessContext {
    return { organizationId: null, actorType: SecretAccessActorTypeENUM.SYSTEM, actorId: actorUserId, source: SecretAccessSourceENUM.SVC };
  }
}
