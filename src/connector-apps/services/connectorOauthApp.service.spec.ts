import { BadRequestException, Logger } from '@nestjs/common';
import { ConnectorOauthApp, SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto';
import { EntityManager, Repository } from 'typeorm';
import { setConnectorAppSnapshot, type ConnectorAppRecord } from '../connectorAppConfig.store.js';
import { VaultOperationError, type AccessContext, type VaultClient } from '../../secretRefs/services/vault.client.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { ConnectorOauthAppService } from './connectorOauthApp.service.js';

const ACTOR = '11111111-1111-1111-1111-111111111111';

// Fully typed mocks: a bare jest.fn() is `any`, which trips the repo's
// type-aware lint rules at every call site.
type MockWrites = {
  save: jest.Mock<Promise<ConnectorOauthApp>, [ConnectorOauthApp]>;
  restore: jest.Mock<Promise<{ affected: number }>, [unknown]>;
};
type MockRepo = MockWrites & {
  findOne: jest.Mock<Promise<ConnectorOauthApp | null>, [unknown]>;
  softDelete: jest.Mock<Promise<{ affected: number }>, [unknown]>;
  manager: { transaction: jest.Mock<Promise<unknown>, [(m: EntityManager) => Promise<unknown>]> };
};
type MockReadRepo = { find: jest.Mock<Promise<ConnectorOauthApp[]>, [unknown]> };
type MockVault = {
  read: jest.Mock<Promise<string>, [string, AccessContext]>;
  write: jest.Mock<Promise<void>, [string, string, AccessContext]>;
  kvDeleteMetadata: jest.Mock<Promise<void>, [string, AccessContext]>;
};
type MockEvents = { emit: jest.Mock<boolean, [string, unknown]> };

/** Minimal row shaped like the entity — only the fields the service reads matter. */
function buildRow(vendor: string, overrides: Partial<ConnectorOauthApp> = {}, standardFields: { updatedDate?: Date; deletedDate?: Date } = {}): ConnectorOauthApp {
  return {
    connectorOauthAppId: `app-${vendor}`,
    vendor,
    credentialsVaultPath: null,
    redirectUri: null,
    config: null,
    enabled: true,
    updatedByUserId: null,
    ...overrides,
    standardFields,
  } as ConnectorOauthApp;
}

describe('ConnectorOauthAppService', () => {
  let svc: ConnectorOauthAppService;
  let repo: MockRepo;
  /**
   * The repository handed to the code INSIDE `manager.transaction`. Kept
   * separate from `repo` so a test can tell the two apart: an op recorded on
   * `repo` instead of here is an op that escaped the transaction.
   */
  let txRepo: MockWrites;
  /** False while the transactional callback is in flight, and after it throws. */
  let txCommitted: boolean;
  let readRepo: MockReadRepo;
  let vault: MockVault;
  let events: MockEvents;

  beforeEach(() => {
    txRepo = { save: jest.fn() as MockWrites['save'], restore: jest.fn() as MockWrites['restore'] };
    txCommitted = false;
    repo = {
      findOne: jest.fn() as MockRepo['findOne'],
      save: jest.fn() as MockRepo['save'],
      softDelete: jest.fn() as MockRepo['softDelete'],
      restore: jest.fn() as MockRepo['restore'],
      manager: { transaction: jest.fn() as MockRepo['manager']['transaction'] },
    };
    // Models the contract the atomicity fix relies on: work done inside the
    // callback is only durable once the callback RESOLVES. A rejecting callback
    // commits nothing, so `txCommitted` stays false and every write it made is
    // rolled back.
    repo.manager.transaction.mockImplementation(async (cb) => {
      const manager = { getRepository: () => txRepo } as unknown as EntityManager;
      const result = await cb(manager);
      txCommitted = true;
      return result;
    });
    readRepo = { find: jest.fn() as MockReadRepo['find'] };
    vault = {
      read: jest.fn() as MockVault['read'],
      write: jest.fn() as MockVault['write'],
      kvDeleteMetadata: jest.fn() as MockVault['kvDeleteMetadata'],
    };
    events = { emit: jest.fn() as MockEvents['emit'] };
    // Echoes back exactly the object it was handed — which is what TypeORM does
    // for a plain-object save. It deliberately does NOT invent an updatedDate:
    // this mock used to, and that fabrication hid a real bug (the service read a
    // field nobody had set, so every upsert response carried `updatedAt: null`
    // AND the row's updatedDate never advanced, which permanently wedged
    // ConnectorAppConfigService's Vault re-read gate). connector-apps.e2e-spec.ts
    // caught it against a real DB. Keep this mock honest.
    txRepo.save.mockImplementation((row) => Promise.resolve(row));
    txRepo.restore.mockResolvedValue({ affected: 1 });
    repo.softDelete.mockResolvedValue({ affected: 1 });
    vault.write.mockResolvedValue(undefined);
    vault.kvDeleteMetadata.mockResolvedValue(undefined);
    svc = new ConnectorOauthAppService(repo as unknown as Repository<ConnectorOauthApp>, readRepo as unknown as Repository<ConnectorOauthApp>, vault as unknown as VaultClient, events as unknown as KFEventEmitterV2);
  });

  /**
   * Every row write must go through the transactional repository — `repo.save`
   * / `repo.restore` are negative controls, and a call landing on either means
   * the write escaped the transaction.
   */
  afterEach(() => {
    expect(repo.save).not.toHaveBeenCalled();
    expect(repo.restore).not.toHaveBeenCalled();
    setConnectorAppSnapshot(new Map());
  });

  /** The single emitted payload, as the audit consumer would receive it. */
  function emitted(name: string): Record<string, unknown> {
    const call = events.emit.mock.calls.find((c) => c[0] === name);
    expect(call).toBeDefined();
    return call![1] as Record<string, unknown>;
  }

  function writtenBlob(): Record<string, unknown> {
    expect(vault.write).toHaveBeenCalledTimes(1);
    return JSON.parse(vault.write.mock.calls[0][1]) as Record<string, unknown>;
  }

  describe('upsert', () => {
    it('writes a new credential blob, saves the row, and emits changed field NAMES only', async () => {
      repo.findOne.mockResolvedValue(null);

      const view = await svc.upsert('monday', ACTOR, { clientId: 'cid-1', clientSecret: 's3cr3t' });

      // No prior row → nothing to read; the blob is created from the body alone.
      expect(vault.read).not.toHaveBeenCalled();
      expect(vault.write).toHaveBeenCalledTimes(1);
      expect(vault.write.mock.calls[0][0]).toBe('connector-apps/monday');
      expect(writtenBlob()).toEqual({ clientId: 'cid-1', clientSecret: 's3cr3t' });
      // Platform-scope write attributed to the acting admin.
      expect(vault.write.mock.calls[0][2]).toEqual({ organizationId: null, actorType: SecretAccessActorTypeENUM.USER, actorId: ACTOR, source: SecretAccessSourceENUM.SVC });

      const saved = txRepo.save.mock.calls[0][0];
      expect(saved.vendor).toBe('monday');
      expect(saved.credentialsVaultPath).toBe('connector-apps/monday');
      expect(saved.updatedByUserId).toBe(ACTOR);
      expect(saved.connectorOauthAppId).toEqual(expect.any(String));
      // The service must stamp the update date itself — see the save() mock's
      // note. Asserted on the SAVED payload (what reaches the DB), and echoed
      // through to the view so the admin UI shows a real "last updated".
      expect(saved.standardFields.updatedDate).toEqual(expect.any(Date));
      expect(view.updatedAt).toBe(saved.standardFields.updatedDate);

      const payload = emitted('connector_app.updated');
      expect(payload).toEqual({ vendor: 'monday', changedFields: ['clientId', 'clientSecret'], actorUserId: ACTOR });
      // Canary: the payload reaches the audit log and the platform event stream.
      expect(JSON.stringify(payload)).not.toContain('s3cr3t');

      // Canary: the response body is the admin UI's view — never the secret.
      expect(view.hasClientSecret).toBe(true);
      expect(view.clientId).toBe('cid-1');
      expect(JSON.stringify(view)).not.toContain('s3cr3t');
    });

    it('rotates ONE secret without clobbering the others (read-modify-write)', async () => {
      repo.findOne.mockResolvedValue(buildRow('monday', { credentialsVaultPath: 'connector-apps/monday' }));
      vault.read.mockResolvedValue(JSON.stringify({ clientId: 'a', clientSecret: 'old' }));

      const view = await svc.upsert('monday', ACTOR, { signingSecret: 'sig' });

      expect(vault.read).toHaveBeenCalledWith('connector-apps/monday', expect.objectContaining({ organizationId: null, actorId: ACTOR }));
      expect(writtenBlob()).toEqual({ clientId: 'a', clientSecret: 'old', signingSecret: 'sig' });
      expect(emitted('connector_app.updated')).toEqual({ vendor: 'monday', changedFields: ['signingSecret'], actorUserId: ACTOR });
      expect(view.hasClientSecret).toBe(true);
      expect(view.hasSigningSecret).toBe(true);
    });

    it('skips Vault entirely for a row-only update', async () => {
      repo.findOne.mockResolvedValue(buildRow('monday', { credentialsVaultPath: 'connector-apps/monday', enabled: true }));

      await svc.upsert('monday', ACTOR, { redirectUri: 'http://localhost:3000/cb', enabled: false });

      expect(vault.read).not.toHaveBeenCalled();
      expect(vault.write).not.toHaveBeenCalled();
      const saved = txRepo.save.mock.calls[0][0];
      expect(saved.redirectUri).toBe('http://localhost:3000/cb');
      expect(saved.enabled).toBe(false);
      // The existing credential pointer survives a row-only write.
      expect(saved.credentialsVaultPath).toBe('connector-apps/monday');
      expect(emitted('connector_app.updated')).toEqual({ vendor: 'monday', changedFields: ['redirectUri', 'enabled'], actorUserId: ACTOR });
    });

    // ─── changedFields is a DIFF, not a presence list ────────────────────────

    it('NEGATIVE CONTROL: re-submitting identical secrets reports NO changed fields', async () => {
      // The seed script re-run: it PUTs the same clientId/clientSecret on every
      // invocation. Presence-based reporting made each run indistinguishable
      // from a real credential rotation in platform_audit_logs — which is the
      // record an investigator would use to date a compromise.
      repo.findOne.mockResolvedValue(buildRow('monday', { credentialsVaultPath: 'connector-apps/monday' }));
      vault.read.mockResolvedValue(JSON.stringify({ clientId: 'cid-1', clientSecret: 's3cr3t' }));

      await svc.upsert('monday', ACTOR, { clientId: 'cid-1', clientSecret: 's3cr3t' });

      expect(emitted('connector_app.updated')).toEqual({ vendor: 'monday', changedFields: [], actorUserId: ACTOR });
      // The event still fires: the write happened, so the snapshot listener must
      // still reload, and the no-op attempt is itself worth auditing.
      expect(events.emit).toHaveBeenCalledTimes(1);
      // And the blob is still written — the diff decides what to REPORT, never
      // what to store, so a value edited straight in Vault stays repairable.
      expect(writtenBlob()).toEqual({ clientId: 'cid-1', clientSecret: 's3cr3t' });
    });

    it('NEGATIVE CONTROL: re-submitting identical row fields reports NO changed fields', async () => {
      repo.findOne.mockResolvedValue(buildRow('monday', { redirectUri: 'http://localhost:3000/cb', enabled: false, config: { region: 'eu' } }));

      await svc.upsert('monday', ACTOR, { redirectUri: 'http://localhost:3000/cb', enabled: false, config: { region: 'eu' } });

      expect(emitted('connector_app.updated')).toEqual({ vendor: 'monday', changedFields: [], actorUserId: ACTOR });
    });

    it('reports ONLY the fields that actually differ in a mixed body', async () => {
      // The positive control for the two above: a diff that reported nothing
      // regardless would pass both of them.
      repo.findOne.mockResolvedValue(buildRow('monday', { credentialsVaultPath: 'connector-apps/monday', redirectUri: 'http://localhost:3000/cb', enabled: true }));
      vault.read.mockResolvedValue(JSON.stringify({ clientId: 'cid-1', clientSecret: 'old' }));

      await svc.upsert('monday', ACTOR, {
        clientId: 'cid-1', // unchanged
        clientSecret: 'rotated', // changed
        redirectUri: 'http://localhost:3000/cb', // unchanged
        enabled: false, // changed
      });

      expect(emitted('connector_app.updated')).toEqual({ vendor: 'monday', changedFields: ['clientSecret', 'enabled'], actorUserId: ACTOR });
    });

    it('treats a first-time secret on an existing row as changed', async () => {
      // No prior blob at all — `undefined` must compare as different, not as
      // "absent so skip".
      repo.findOne.mockResolvedValue(buildRow('monday'));

      await svc.upsert('monday', ACTOR, { signingSecret: 'sig' });

      expect(vault.read).not.toHaveBeenCalled();
      expect(emitted('connector_app.updated')).toEqual({ vendor: 'monday', changedFields: ['signingSecret'], actorUserId: ACTOR });
    });

    it('re-creates a soft-deleted vendor by reusing and restoring its row', async () => {
      // The unique index on `vendor` is NOT partial, so the soft-deleted row
      // still owns the slot: inserting a second row would raise a 23505.
      repo.findOne.mockResolvedValue(buildRow('monday', { credentialsVaultPath: 'connector-apps/monday', redirectUri: 'http://old/cb', enabled: false }, { deletedDate: new Date('2026-08-01T00:00:00.000Z') }));

      const view = await svc.upsert('monday', ACTOR, { clientSecret: 'fresh' });

      expect(repo.findOne).toHaveBeenCalledWith({ where: { vendor: 'monday' }, withDeleted: true });
      // Restore and save are ONE transaction, both on the transactional repo.
      expect(repo.manager.transaction).toHaveBeenCalledTimes(1);
      expect(txRepo.restore).toHaveBeenCalledWith({ vendor: 'monday' });
      expect(txCommitted).toBe(true);
      const saved = txRepo.save.mock.calls[0][0];
      expect(saved.connectorOauthAppId).toBe('app-monday');
      // A re-create starts from DEFAULTS: `remove()` purged the Vault blob and
      // the deleted row's config is not what the admin is re-registering.
      expect(vault.read).not.toHaveBeenCalled();
      expect(writtenBlob()).toEqual({ clientSecret: 'fresh' });
      expect(saved.redirectUri).toBeNull();
      expect(saved.enabled).toBe(true);
      expect(view.enabled).toBe(true);
    });

    it('does not restore a row that is not deleted', async () => {
      repo.findOne.mockResolvedValue(buildRow('monday', { credentialsVaultPath: 'connector-apps/monday' }));
      vault.read.mockResolvedValue(JSON.stringify({ clientId: 'a' }));

      await svc.upsert('monday', ACTOR, { clientSecret: 'rotated' });

      expect(txRepo.restore).not.toHaveBeenCalled();
      expect(txRepo.save.mock.calls[0][0].connectorOauthAppId).toBe('app-monday');
    });

    it('rolls the restore back when the row save fails, leaving the vendor deleted', async () => {
      repo.findOne.mockResolvedValue(buildRow('monday', { credentialsVaultPath: 'connector-apps/monday' }, { deletedDate: new Date('2026-08-01T00:00:00.000Z') }));
      txRepo.save.mockRejectedValue(new Error('constraint violation'));

      await expect(svc.upsert('monday', ACTOR, { clientSecret: 'fresh' })).rejects.toThrow('constraint violation');

      // Both writes were issued through the SAME transactional repository, so
      // the failed save takes the restore down with it. Were the restore
      // outside the transaction, the vendor would come back live — carrying its
      // pre-delete config and pointing at the fresh blob written above — with no
      // connector_app.updated event and no audit row to explain it.
      expect(txRepo.restore).toHaveBeenCalledWith({ vendor: 'monday' });
      expect(txCommitted).toBe(false);
      expect(events.emit).not.toHaveBeenCalled();
    });

    describe('the row of a live vendor cannot be saved (svc-025-01)', () => {
      const PATH = 'connector-apps/zendesk';
      beforeEach(() => {
        repo.findOne.mockResolvedValue(buildRow('zendesk', { credentialsVaultPath: PATH }));
        vault.read.mockResolvedValue(JSON.stringify({ clientId: 'id', clientSecret: 'old' }));
        txRepo.save.mockRejectedValue(new Error('connection lost'));
      });

      it('puts the old secrets back', async () => {
        await expect(svc.upsert('zendesk', ACTOR, { clientSecret: 'new' })).rejects.toThrow('connection lost');

        expect(vault.write).toHaveBeenCalledTimes(2);
        expect(vault.write.mock.calls[1][0]).toBe(PATH);
        expect(JSON.parse(vault.write.mock.calls[1][1])).toEqual({ clientId: 'id', clientSecret: 'old' });
        expect(events.emit).not.toHaveBeenCalled();
      });

      it('reports the change when the old secrets cannot be put back', async () => {
        vault.write.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('sealed'));

        await expect(svc.upsert('zendesk', ACTOR, { clientSecret: 'new' })).rejects.toThrow('connection lost');

        expect(emitted('connector_app.updated')).toEqual({ vendor: 'zendesk', changedFields: ['clientSecret'], actorUserId: ACTOR });
      });
    });

    it('refuses enabled: null before it writes anything (svc-025-01)', async () => {
      await expect(svc.upsert('zendesk', ACTOR, { clientSecret: 'new', enabled: null as unknown as boolean })).rejects.toBeInstanceOf(BadRequestException);
      expect(vault.write).not.toHaveBeenCalled();
      expect(txRepo.save).not.toHaveBeenCalled();
    });

    it('rejects a malformed vendor slug before touching the DB, Vault, or the event bus', async () => {
      await expect(svc.upsert('Bad Vendor!', ACTOR, { clientSecret: 's3cr3t' })).rejects.toBeInstanceOf(BadRequestException);

      expect(repo.findOne).not.toHaveBeenCalled();
      expect(repo.manager.transaction).not.toHaveBeenCalled();
      expect(txRepo.save).not.toHaveBeenCalled();
      expect(vault.read).not.toHaveBeenCalled();
      expect(vault.write).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('normalizes the vendor slug to lowercase everywhere it is used', async () => {
      repo.findOne.mockResolvedValue(null);

      await svc.upsert('Monday', ACTOR, { clientSecret: 's3cr3t' });

      expect(repo.findOne).toHaveBeenCalledWith({ where: { vendor: 'monday' }, withDeleted: true });
      expect(vault.write.mock.calls[0][0]).toBe('connector-apps/monday');
      expect(txRepo.save.mock.calls[0][0].vendor).toBe('monday');
      expect(emitted('connector_app.updated')['vendor']).toBe('monday');
    });

    it('treats a Vault 404 on the existing blob as an empty blob rather than an error', async () => {
      repo.findOne.mockResolvedValue(buildRow('monday', { credentialsVaultPath: 'connector-apps/monday' }));
      vault.read.mockRejectedValue(new VaultOperationError('Vault read failed (404)', 404));

      await svc.upsert('monday', ACTOR, { clientSecret: 'fresh' });

      expect(writtenBlob()).toEqual({ clientSecret: 'fresh' });
    });

    it('ABORTS the rotation when the existing blob cannot be read (never overwrite unread secrets)', async () => {
      repo.findOne.mockResolvedValue(buildRow('monday', { credentialsVaultPath: 'connector-apps/monday' }));
      vault.read.mockRejectedValue(new VaultOperationError('Vault read failed (403)', 403));

      await expect(svc.upsert('monday', ACTOR, { clientSecret: 'fresh' })).rejects.toThrow();

      // A body-only write here would have destroyed the clientId/signingSecret
      // that the failed read did not return.
      expect(vault.write).not.toHaveBeenCalled();
      expect(repo.manager.transaction).not.toHaveBeenCalled();
      expect(txRepo.save).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('never echoes the stored blob when it fails to parse', async () => {
      repo.findOne.mockResolvedValue(buildRow('monday', { credentialsVaultPath: 'connector-apps/monday' }));
      vault.read.mockResolvedValue('{"clientSecret":"sk_live_leak"');

      const err: unknown = await svc.upsert('monday', ACTOR, { clientSecret: 'fresh' }).then(
        () => null,
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(Error);
      // V8's SyntaxError message embeds a window of its INPUT — and the input
      // here IS the credential blob. Logger redaction is key-based and cannot
      // scrub a message string, so the message must be fixed text.
      expect((err as Error).message).not.toContain('sk_live_leak');
      expect(vault.write).not.toHaveBeenCalled();
    });
  });

  describe('remove', () => {
    it('soft-deletes the row, purges the Vault path, and emits connector_app.deleted', async () => {
      await svc.remove('monday', ACTOR);

      expect(repo.softDelete).toHaveBeenCalledWith({ vendor: 'monday' });
      expect(vault.kvDeleteMetadata).toHaveBeenCalledWith('connector-apps/monday', expect.objectContaining({ organizationId: null, actorType: SecretAccessActorTypeENUM.SYSTEM, actorId: ACTOR }));
      expect(emitted('connector_app.deleted')).toEqual({ vendor: 'monday', actorUserId: ACTOR });
    });

    it('still deletes the row and emits when the Vault purge fails (best-effort)', async () => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      vault.kvDeleteMetadata.mockRejectedValue(new Error('vault down'));

      await expect(svc.remove('monday', ACTOR)).resolves.toBeUndefined();

      expect(repo.softDelete).toHaveBeenCalledWith({ vendor: 'monday' });
      expect(emitted('connector_app.deleted')).toEqual({ vendor: 'monday', actorUserId: ACTOR });
      error.mockRestore();
    });

    it('rejects a malformed vendor slug before deleting anything', async () => {
      await expect(svc.remove('../etc/passwd', ACTOR)).rejects.toBeInstanceOf(BadRequestException);
      expect(repo.softDelete).not.toHaveBeenCalled();
      expect(vault.kvDeleteMetadata).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });
  });

  describe('listViews', () => {
    it('reports credential presence from the in-process snapshot without echoing secrets', async () => {
      const snapshot = new Map<string, ConnectorAppRecord>([['zendesk', { vendor: 'zendesk', enabled: true, clientId: 'cid-z', clientSecret: 'sk_live_zendesk', signingSecret: 'whsec_zendesk' }]]);
      setConnectorAppSnapshot(snapshot);
      readRepo.find.mockResolvedValue([
        buildRow('zendesk', { credentialsVaultPath: 'connector-apps/zendesk', redirectUri: 'http://cb', config: { subdomain: 'acme' }, updatedByUserId: ACTOR }, { updatedDate: new Date('2026-08-20T12:00:00.000Z') }),
        buildRow('monday', { credentialsVaultPath: 'connector-apps/monday', enabled: false }),
      ]);

      const views = await svc.listViews();

      // Stable ordering — the admin page renders this list as-is.
      expect(readRepo.find).toHaveBeenCalledWith({ order: { vendor: 'ASC' } });
      expect(views).toEqual([
        { vendor: 'zendesk', clientId: 'cid-z', redirectUri: 'http://cb', config: { subdomain: 'acme' }, enabled: true, hasClientSecret: true, hasSigningSecret: true, updatedAt: new Date('2026-08-20T12:00:00.000Z'), updatedByUserId: ACTOR },
        // Absent from the snapshot (Vault was down at boot) → degraded read:
        // flags false rather than a failed request.
        { vendor: 'monday', clientId: null, redirectUri: null, config: null, enabled: false, hasClientSecret: false, hasSigningSecret: false, updatedAt: null, updatedByUserId: null },
      ]);
      // Canary: this array is the admin API response body.
      expect(JSON.stringify(views)).not.toContain('sk_live_zendesk');
      expect(JSON.stringify(views)).not.toContain('whsec_zendesk');
    });
  });
});
