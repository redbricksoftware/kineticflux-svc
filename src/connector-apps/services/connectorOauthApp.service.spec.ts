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
  findOne: jest.Mock<Promise<ConnectorOauthApp | null>, [unknown]>;
  softDelete: jest.Mock<Promise<{ affected: number }>, [unknown]>;
  update: jest.Mock<Promise<{ affected: number }>, [unknown, unknown]>;
  save: jest.Mock<Promise<ConnectorOauthApp>, [ConnectorOauthApp]>;
  restore: jest.Mock<Promise<{ affected: number }>, [unknown]>;
};
type MockRepo = Omit<MockWrites, 'update'> & {
  find: jest.Mock<Promise<ConnectorOauthApp[]>, [unknown]>;
  manager: { transaction: jest.Mock<Promise<unknown>, [(m: EntityManager) => Promise<unknown>]> };
};
type MockReadRepo = { find: jest.Mock<Promise<ConnectorOauthApp[]>, [unknown]> };
type MockVault = {
  readWithVersion: jest.Mock<Promise<{ value: string | null; version: number; writtenAt?: Date }>, [string, AccessContext]>;
  writeAtVersion: jest.Mock<Promise<number | null>, [string, string, number, AccessContext]>;
  destroyVersions: jest.Mock<Promise<void>, [string, number[], AccessContext]>;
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
    const findOne = jest.fn() as MockRepo['findOne'];
    const softDelete = jest.fn() as MockRepo['softDelete'];
    txRepo = {
      findOne,
      softDelete,
      update: jest.fn((_where: unknown, _to: unknown) => Promise.resolve({ affected: 1 })),
      save: jest.fn() as MockWrites['save'],
      restore: jest.fn() as MockWrites['restore'],
    };
    txCommitted = false;
    repo = {
      find: jest.fn() as MockRepo['find'],
      findOne,
      save: jest.fn() as MockRepo['save'],
      softDelete,
      restore: jest.fn() as MockRepo['restore'],
      manager: { transaction: jest.fn() as MockRepo['manager']['transaction'] },
    };
    // Models the contract the atomicity fix relies on: work done inside the
    // callback is only durable once the callback RESOLVES. A rejecting callback
    // commits nothing, so `txCommitted` stays false and every write it made is
    // rolled back.
    repo.manager.transaction.mockImplementation(async (cb) => {
      const manager = { getRepository: () => txRepo, query: () => Promise.resolve([{ mine: true }]) } as unknown as EntityManager;
      const result = await cb(manager);
      txCommitted = true;
      return result;
    });
    readRepo = { find: jest.fn() as MockReadRepo['find'] };
    vault = {
      readWithVersion: jest.fn() as MockVault['readWithVersion'],
      writeAtVersion: jest.fn() as MockVault['writeAtVersion'],
      destroyVersions: jest.fn() as MockVault['destroyVersions'],
      kvDeleteMetadata: jest.fn((_path: string, _ctx: AccessContext) => Promise.resolve()),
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
    // What a purge that failed left behind. A registration that has no secrets must not take it over.
    vault.readWithVersion.mockResolvedValue({ value: '{"clientId":"left over"}', version: 2 });
    vault.writeAtVersion.mockImplementation((_path, _value, version) => Promise.resolve(version + 1));
    vault.destroyVersions.mockResolvedValue(undefined);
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
    expect(vault.writeAtVersion).toHaveBeenCalledTimes(1);
    return JSON.parse(vault.writeAtVersion.mock.calls[0][1]) as Record<string, unknown>;
  }

  describe('upsert', () => {
    it('writes a new credential blob, saves the row, and emits changed field NAMES only', async () => {
      repo.findOne.mockResolvedValue(null);

      const view = await svc.upsert('monday', ACTOR, { clientId: 'cid-1', clientSecret: 's3cr3t' });

      // No prior row → the blob is created from the body alone.
      expect(vault.writeAtVersion).toHaveBeenCalledTimes(1);
      expect(vault.writeAtVersion.mock.calls[0][0]).toBe('connector-apps/monday');
      expect(writtenBlob()).toEqual({ clientId: 'cid-1', clientSecret: 's3cr3t' });
      // Platform-scope write attributed to the acting admin.
      expect(vault.writeAtVersion.mock.calls[0][3]).toEqual({ organizationId: null, actorType: SecretAccessActorTypeENUM.USER, actorId: ACTOR, source: SecretAccessSourceENUM.SVC });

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
      vault.readWithVersion.mockResolvedValue({ value: JSON.stringify({ clientId: 'a', clientSecret: 'old' }), version: 3 });

      const view = await svc.upsert('monday', ACTOR, { signingSecret: 'sig' });

      expect(vault.readWithVersion).toHaveBeenCalledWith('connector-apps/monday', expect.objectContaining({ organizationId: null, actorId: ACTOR }));
      expect(writtenBlob()).toEqual({ clientId: 'a', clientSecret: 'old', signingSecret: 'sig' });
      expect(emitted('connector_app.updated')).toEqual({ vendor: 'monday', changedFields: ['signingSecret'], actorUserId: ACTOR });
      expect(view.hasClientSecret).toBe(true);
      expect(view.hasSigningSecret).toBe(true);
    });

    it('skips Vault entirely for a row-only update', async () => {
      repo.findOne.mockResolvedValue(buildRow('monday', { credentialsVaultPath: 'connector-apps/monday', enabled: true }));

      await svc.upsert('monday', ACTOR, { redirectUri: 'http://localhost:3000/cb', enabled: false });

      expect(vault.readWithVersion).not.toHaveBeenCalled();
      expect(vault.writeAtVersion).not.toHaveBeenCalled();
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
      vault.readWithVersion.mockResolvedValue({ value: JSON.stringify({ clientId: 'cid-1', clientSecret: 's3cr3t' }), version: 3 });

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
      vault.readWithVersion.mockResolvedValue({ value: JSON.stringify({ clientId: 'cid-1', clientSecret: 'old' }), version: 3 });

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

      expect(writtenBlob()).toEqual({ signingSecret: 'sig' });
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
      expect(writtenBlob()).toEqual({ clientSecret: 'fresh' });
      expect(saved.redirectUri).toBeNull();
      expect(saved.enabled).toBe(true);
      expect(view.enabled).toBe(true);
    });

    it('does not restore a row that is not deleted', async () => {
      repo.findOne.mockResolvedValue(buildRow('monday', { credentialsVaultPath: 'connector-apps/monday' }));
      vault.readWithVersion.mockResolvedValue({ value: JSON.stringify({ clientId: 'a' }), version: 3 });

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
      await expect(repo.manager.transaction.mock.results[0].value).rejects.toThrow('constraint violation');
      expect(events.emit).not.toHaveBeenCalled();
    });

    describe('the row of a live vendor cannot be saved (svc-025-01)', () => {
      const PATH = 'connector-apps/zendesk';
      beforeEach(() => {
        repo.findOne.mockResolvedValue(buildRow('zendesk', { credentialsVaultPath: PATH }));
        vault.readWithVersion.mockResolvedValue({ value: JSON.stringify({ clientId: 'id', clientSecret: 'old' }), version: 3 });
        txRepo.save.mockRejectedValue(new Error('connection lost'));
      });

      it('puts the old secrets back', async () => {
        vault.readWithVersion.mockResolvedValueOnce({ value: '{"clientId":"id","clientSecret":"old"}', version: 3 }).mockResolvedValueOnce({ value: '{"clientId":"id","clientSecret":"new"}', version: 4 });
        await expect(svc.upsert('zendesk', ACTOR, { clientSecret: 'new' })).rejects.toThrow('connection lost');

        expect(vault.writeAtVersion).toHaveBeenCalledTimes(2);
        expect(vault.writeAtVersion.mock.calls[1][0]).toBe(PATH);
        expect(JSON.parse(vault.writeAtVersion.mock.calls[1][1])).toEqual({ clientId: 'id', clientSecret: 'old' });
        expect(events.emit).not.toHaveBeenCalled();
      });

      it('reports the change when the old secrets cannot be put back', async () => {
        vault.writeAtVersion.mockResolvedValueOnce(4).mockRejectedValueOnce(new Error('sealed'));

        await expect(svc.upsert('zendesk', ACTOR, { clientSecret: 'new' })).rejects.toThrow('connection lost');

        expect(emitted('connector_app.updated')).toEqual({ vendor: 'zendesk', changedFields: ['clientSecret'], actorUserId: ACTOR });
      });

      describe('Vault does not answer in time to the write', () => {
        let warn: jest.SpyInstance;
        beforeEach(() => (warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)));
        afterEach(() => warn.mockRestore());

        const OLD = { clientId: 'id', clientSecret: 'old' };
        /** A path in Vault that keeps to versions, and loses the answer to the first write. */
        const pathWith = (start: object | null, isMade: boolean) => {
          let now = { value: start && JSON.stringify(start), version: start ? 3 : 0 };
          let isFirst = true;
          vault.readWithVersion.mockImplementation(() => Promise.resolve(now));
          vault.writeAtVersion.mockImplementation((_path, value, version) => {
            const answers = !isFirst;
            isFirst = false;
            const fits = version === now.version;
            if (fits && (answers || isMade)) now = { value, version: version + 1 };
            return answers ? Promise.resolve(fits ? version + 1 : null) : Promise.reject(new Error('Vault timed out'));
          });
          vault.destroyVersions.mockImplementation((_path, versions) => {
            if (versions.includes(now.version)) now = { ...now, value: null };
            return Promise.resolve();
          });
          return { put: (value: object) => (now = { value: JSON.stringify(value), version: now.version + 1 }), stored: () => (now.value === null ? null : (JSON.parse(now.value) as unknown)), version: () => now.version };
        };

        it.each([true, false])('and has made it: %s. The old secrets are there again, and the write cannot come late', async (isMade) => {
          const path = pathWith(OLD, isMade);
          await expect(svc.upsert('zendesk', ACTOR, { clientSecret: 'new' })).rejects.toThrow('Vault timed out');
          expect(path.stored()).toEqual(OLD);
          expect(path.version()).toBeGreaterThan(3);
          expect(events.emit).not.toHaveBeenCalled();

          txRepo.save.mockImplementation((row) => Promise.resolve(row));
          await svc.upsert('zendesk', ACTOR, { clientSecret: 'new' });
          expect(emitted('connector_app.updated')).toMatchObject({ changedFields: ['clientSecret'] });
        });

        it.each([true, false])('of a first registration, and has made it: %s. Nothing stays', async (isMade) => {
          repo.findOne.mockResolvedValue(null);
          const path = pathWith(null, isMade);
          await expect(svc.upsert('zendesk', ACTOR, { clientSecret: 'new' })).rejects.toThrow('Vault timed out');
          expect(path.stored()).toBeNull();
          // Vault can still make the write that it has not answered: the version it follows is used up.
          expect(path.version()).toBeGreaterThan(0);
          expect(vault.destroyVersions.mock.calls.map(([, versions]) => versions)).toEqual([Array.from({ length: path.version() }, (_, index) => index + 1)]);
          expect(events.emit).not.toHaveBeenCalled();
          expect(warn).not.toHaveBeenCalled();
        });

        it('and makes it while it is undone: the undo is tried again (svc-1008-06)', async () => {
          const path = pathWith(OLD, false);
          const write = vault.writeAtVersion.getMockImplementation()!;
          let own = '';
          vault.writeAtVersion.mockImplementationOnce((...args) => ((own = args[1]), write(...args)));
          vault.writeAtVersion.mockImplementationOnce((...args) => (path.put(JSON.parse(own) as object), write(...args)));
          await expect(svc.upsert('zendesk', ACTOR, { clientSecret: 'new' })).rejects.toThrow('Vault timed out');
          expect(path.stored()).toEqual(OLD);
          expect(vault.writeAtVersion).toHaveBeenCalledTimes(3);
          expect(events.emit).not.toHaveBeenCalled();
        });

        it.each([
          ['a change', OLD],
          ['a first registration', null],
        ])('of %s, and the same form was saved over another server: its secrets stay (svc-1008-06)', async (_, start) => {
          const before = start && buildRow('zendesk', { credentialsVaultPath: PATH }, { updatedDate: new Date(1) });
          repo.findOne.mockResolvedValueOnce(before).mockResolvedValue(buildRow('zendesk', { credentialsVaultPath: PATH }, { updatedDate: new Date(2) }));
          const path = pathWith(start, false);
          const lost = vault.writeAtVersion.getMockImplementation()!;
          vault.writeAtVersion.mockImplementationOnce((...args) => lost(...args).finally(() => path.put({ ...start, clientSecret: 'new' })));
          await expect(svc.upsert('zendesk', ACTOR, { clientSecret: 'new' })).rejects.toThrow('Vault timed out');
          expect(path.stored()).toEqual({ ...start, clientSecret: 'new' });
        });

        it.each([
          ['a change', OLD],
          ['a first registration', null],
        ])('of %s, and somebody else has written since: theirs stay', async (_, start) => {
          if (!start) repo.findOne.mockResolvedValue(null);
          const path = pathWith(start, false);
          const lost = vault.writeAtVersion.getMockImplementation()!;
          vault.writeAtVersion.mockImplementationOnce((...args) => lost(...args).finally(() => path.put({ clientSecret: 'theirs' })));
          await expect(svc.upsert('zendesk', ACTOR, { clientSecret: 'new' })).rejects.toThrow('Vault timed out');
          expect(path.stored()).toEqual({ clientSecret: 'theirs' });
          expect(events.emit).not.toHaveBeenCalled();
        });
      });

      it('reports of its secrets what somebody else took over since, and leaves theirs (svc-1008-06)', async () => {
        vault.writeAtVersion.mockResolvedValueOnce(4);
        vault.readWithVersion.mockResolvedValueOnce({ value: '{"clientId":"id","clientSecret":"old"}', version: 3 }).mockResolvedValueOnce({ value: '{"clientId":"theirs","clientSecret":"new"}', version: 5 });

        await expect(svc.upsert('zendesk', ACTOR, { clientId: 'mine', clientSecret: 'new' })).rejects.toThrow('connection lost');

        expect(emitted('connector_app.updated')).toEqual({ vendor: 'zendesk', changedFields: ['clientSecret'], actorUserId: ACTOR });
      });

      it('removes the secrets of a first registration, but not those that somebody else entered since (svc-1008-06, svc-1008-07)', async () => {
        repo.findOne.mockResolvedValue(null);
        vault.readWithVersion.mockResolvedValueOnce({ value: null, version: 0 }).mockResolvedValueOnce({ value: '{"clientSecret":"new"}', version: 1 });
        await expect(svc.upsert('zendesk', ACTOR, { clientSecret: 'new' })).rejects.toThrow('connection lost');
        expect(vault.destroyVersions.mock.calls.map(([path, versions]) => [path, versions])).toEqual([[PATH, [1, 2]]]);

        vault.readWithVersion.mockResolvedValueOnce({ value: null, version: 0 }).mockResolvedValueOnce({ value: '{"clientSecret":"theirs"}', version: 2 });
        await expect(svc.upsert('zendesk', ACTOR, { clientSecret: 'new' })).rejects.toThrow('connection lost');
        expect(vault.destroyVersions).toHaveBeenCalledTimes(1);
        expect(events.emit).not.toHaveBeenCalled();
      });
    });

    it('reads again when somebody else stored secrets meanwhile, and gives up in the end (svc-1008-06)', async () => {
      repo.findOne.mockResolvedValue(buildRow('zendesk', { credentialsVaultPath: 'connector-apps/zendesk' }));
      vault.readWithVersion.mockResolvedValueOnce({ value: '{"clientId":"a"}', version: 3 }).mockResolvedValue({ value: '{"clientId":"a","signingSecret":"theirs"}', version: 4 });
      vault.writeAtVersion.mockResolvedValueOnce(null);
      await svc.upsert('zendesk', ACTOR, { clientSecret: 'mine' });
      const [, value, version] = vault.writeAtVersion.mock.calls[1];
      expect([JSON.parse(value), version]).toEqual([{ clientId: 'a', clientSecret: 'mine', signingSecret: 'theirs' }, 4]);
      expect(vault.writeAtVersion.mock.calls[0][2]).toBe(3);
      expect(txRepo.save).toHaveBeenCalledTimes(1);

      vault.writeAtVersion.mockResolvedValue(null);
      await expect(svc.upsert('zendesk', ACTOR, { clientSecret: 'mine' })).rejects.toMatchObject({ status: 409, response: { code: 'CONNECTOR_APP_CHANGED' } });
      expect(txRepo.save).toHaveBeenCalledTimes(1);
    });

    it('one process makes one change at a time, so that changes that wait for Vault never fill the pool (svc-1008-06)', async () => {
      let answer!: (stored: { value: null; version: number }) => void;
      vault.readWithVersion.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      const first = svc.upsert('zendesk', ACTOR, { clientSecret: 'one' });
      const others = ['monday', 'asana', 'jira'].map((vendor) => svc.upsert(vendor, ACTOR, { clientSecret: 'two' }));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(repo.manager.transaction).toHaveBeenCalledTimes(1);

      answer({ value: null, version: 0 });
      await Promise.all([first, ...others]);
      expect(txRepo.save.mock.calls.map(([row]) => row.vendor).sort()).toEqual(['asana', 'jira', 'monday', 'zendesk']);
    });

    it('refuses enabled: null before it writes anything (svc-025-01)', async () => {
      await expect(svc.upsert('zendesk', ACTOR, { clientSecret: 'new', enabled: null as unknown as boolean })).rejects.toBeInstanceOf(BadRequestException);
      expect(vault.writeAtVersion).not.toHaveBeenCalled();
      expect(txRepo.save).not.toHaveBeenCalled();
    });

    it('rejects a malformed vendor slug before touching the DB, Vault, or the event bus', async () => {
      await expect(svc.upsert('Bad Vendor!', ACTOR, { clientSecret: 's3cr3t' })).rejects.toBeInstanceOf(BadRequestException);

      expect(repo.findOne).not.toHaveBeenCalled();
      expect(repo.manager.transaction).not.toHaveBeenCalled();
      expect(txRepo.save).not.toHaveBeenCalled();
      expect(vault.readWithVersion).not.toHaveBeenCalled();
      expect(vault.writeAtVersion).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('normalizes the vendor slug to lowercase everywhere it is used', async () => {
      repo.findOne.mockResolvedValue(null);

      await svc.upsert('Monday', ACTOR, { clientSecret: 's3cr3t' });

      expect(repo.findOne).toHaveBeenCalledWith({ where: { vendor: 'monday' }, withDeleted: true });
      expect(vault.writeAtVersion.mock.calls[0][0]).toBe('connector-apps/monday');
      expect(txRepo.save.mock.calls[0][0].vendor).toBe('monday');
      expect(emitted('connector_app.updated')['vendor']).toBe('monday');
    });

    it('treats a Vault 404 on the existing blob as an empty blob rather than an error', async () => {
      repo.findOne.mockResolvedValue(buildRow('monday', { credentialsVaultPath: 'connector-apps/monday' }));
      vault.readWithVersion.mockResolvedValue({ value: null, version: 0 });

      await svc.upsert('monday', ACTOR, { clientSecret: 'fresh' });

      expect(writtenBlob()).toEqual({ clientSecret: 'fresh' });
    });

    it('ABORTS the rotation when the existing blob cannot be read (never overwrite unread secrets)', async () => {
      repo.findOne.mockResolvedValue(buildRow('monday', { credentialsVaultPath: 'connector-apps/monday' }));
      vault.readWithVersion.mockRejectedValue(new VaultOperationError('Vault read failed (403)', 403));

      await expect(svc.upsert('monday', ACTOR, { clientSecret: 'fresh' })).rejects.toThrow();

      // A body-only write here would have destroyed the clientId/signingSecret
      // that the failed read did not return.
      expect(vault.writeAtVersion).not.toHaveBeenCalled();
      expect(txCommitted).toBe(false);
      expect(txRepo.save).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('never echoes the stored blob when it fails to parse', async () => {
      repo.findOne.mockResolvedValue(buildRow('monday', { credentialsVaultPath: 'connector-apps/monday' }));
      vault.readWithVersion.mockResolvedValue({ value: '{"clientSecret":"sk_live_leak"', version: 3 });

      const err: unknown = await svc.upsert('monday', ACTOR, { clientSecret: 'fresh' }).then(
        () => null,
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(Error);
      // V8's SyntaxError message embeds a window of its INPUT — and the input
      // here IS the credential blob. Logger redaction is key-based and cannot
      // scrub a message string, so the message must be fixed text.
      expect((err as Error).message).not.toContain('sk_live_leak');
      expect(vault.writeAtVersion).not.toHaveBeenCalled();
    });
  });

  describe('Vault does not let svc destroy versions, as with an older policy (svc-1008-06)', () => {
    let logged: string[];
    beforeEach(() => {
      logged = [];
      for (const level of ['error', 'warn'] as const) jest.spyOn(Logger.prototype, level).mockImplementation((...[message]: unknown[]) => void logged.push(`${level}: ${String(message)}`));
      vault.destroyVersions.mockRejectedValue(new VaultOperationError('Vault auth failed (403)', 403));
    });
    afterEach(() => jest.restoreAllMocks());

    it('a delete removes the path, and says what to install', async () => {
      await svc.remove('monday', ACTOR);
      expect(vault.kvDeleteMetadata.mock.calls).toEqual([['connector-apps/monday', expect.objectContaining({ actorId: ACTOR })]]);
      expect(txRepo.update).toHaveBeenCalledWith({ vendor: 'monday' }, { credentialsVaultPath: null });
      expect(logged).toEqual([expect.stringMatching(/^warn: .*svc-policy\.hcl/)]);
    });

    it('a registration made between the delete and its purge is left alone', async () => {
      repo.findOne.mockResolvedValue(buildRow('monday'));
      await svc.remove('monday', ACTOR);
      expect([vault.destroyVersions, vault.kvDeleteMetadata].map((remove) => remove.mock.calls)).toEqual([[], []]);
    });

    it('another failure than a refusal does not remove the path', async () => {
      vault.destroyVersions.mockRejectedValue(new Error('timed out'));
      await svc.remove('monday', ACTOR);
      expect(vault.kvDeleteMetadata).not.toHaveBeenCalled();
    });

    it('the undo of a first registration removes the path, and no change is reported', async () => {
      repo.findOne.mockResolvedValue(null);
      txRepo.save.mockRejectedValue(new Error('connection lost'));
      vault.readWithVersion.mockResolvedValueOnce({ value: null, version: 0 }).mockResolvedValueOnce({ value: '{"clientSecret":"new"}', version: 1 });
      await expect(svc.upsert('zendesk', ACTOR, { clientSecret: 'new' })).rejects.toThrow('connection lost');
      expect(vault.kvDeleteMetadata).toHaveBeenCalledTimes(1);
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('but not while its write can still come: a deleted row keeps the path for the daily job, and the log does not say that the new secrets are in use', async () => {
      repo.findOne.mockResolvedValue(null);
      vault.readWithVersion.mockResolvedValue({ value: null, version: 0 });
      vault.writeAtVersion.mockRejectedValueOnce(new Error('timed out'));
      await expect(svc.upsert('zendesk', ACTOR, { clientSecret: 'new' })).rejects.toThrow('timed out');
      expect(vault.kvDeleteMetadata).not.toHaveBeenCalled();
      expect(txRepo.save.mock.calls).toEqual([[expect.objectContaining({ vendor: 'zendesk', credentialsVaultPath: 'connector-apps/zendesk', enabled: false, standardFields: { deletedDate: expect.any(Date) as unknown } })]]);
      expect(logged).toEqual([expect.stringMatching(/^error: The registration of zendesk was not saved, and what it may have left in Vault could not be destroyed; it is tried again every day/)]);
      expect(events.emit).not.toHaveBeenCalled();
    });
  });

  describe('remove', () => {
    it('soft-deletes the row, purges the Vault path, and emits connector_app.deleted', async () => {
      await svc.remove('monday', ACTOR);

      expect(repo.softDelete).toHaveBeenCalledWith({ vendor: 'monday' });
      // Only what is there now, not the path: a late answer of Vault must not take a registration made since.
      expect(vault.destroyVersions).toHaveBeenCalledWith('connector-apps/monday', [1, 2], expect.objectContaining({ organizationId: null, actorType: SecretAccessActorTypeENUM.SYSTEM, actorId: ACTOR }));
      expect(emitted('connector_app.deleted')).toEqual({ vendor: 'monday', actorUserId: ACTOR });
    });

    it('still deletes the row and emits when the Vault purge fails (best-effort)', async () => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      vault.destroyVersions.mockRejectedValue(new Error('vault down'));

      await expect(svc.remove('monday', ACTOR)).resolves.toBeUndefined();

      expect(repo.softDelete).toHaveBeenCalledWith({ vendor: 'monday' });
      expect(emitted('connector_app.deleted')).toEqual({ vendor: 'monday', actorUserId: ACTOR });
      error.mockRestore();
    });

    it('what stayed in Vault is removed the next day, but not what was stored after the row was deleted (svc-1008-06)', async () => {
      const [error, warn] = (['error', 'warn'] as const).map((level) => jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined));
      vault.destroyVersions.mockRejectedValueOnce(new Error('vault down'));
      await svc.remove('monday', ACTOR);
      expect(txRepo.update).not.toHaveBeenCalled();

      const deleted = { deletedDate: new Date(1000) };
      const rows = [buildRow('zendesk'), buildRow('monday', {}, deleted), buildRow('newer', {}, deleted)];
      repo.find.mockResolvedValue(rows);
      repo.findOne.mockImplementation((options) => Promise.resolve(rows.find(({ vendor }) => vendor === (options as { where: { vendor: string } }).where.vendor) ?? null));
      vault.readWithVersion.mockImplementation((path) => Promise.resolve({ value: '{"clientSecret":"s"}', version: 3, writtenAt: new Date(path.endsWith('newer') ? 1001 : 999) }));
      vault.destroyVersions.mockClear();
      await svc.purgeDeleted();
      expect(vault.destroyVersions.mock.calls.map(([path, versions]) => [path, versions])).toEqual([['connector-apps/monday', [1, 2, 3]]]);
      expect(txRepo.update.mock.calls).toEqual([[{ vendor: 'monday' }, { credentialsVaultPath: null }]]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('newer'));

      // An administrator who deletes it again means it.
      await svc.remove('newer', ACTOR);
      expect(vault.destroyVersions).toHaveBeenLastCalledWith('connector-apps/newer', [1, 2, 3], expect.anything());
      error.mockRestore();
      warn.mockRestore();
    });

    it('rejects a malformed vendor slug before deleting anything', async () => {
      await expect(svc.remove('../etc/passwd', ACTOR)).rejects.toBeInstanceOf(BadRequestException);
      expect(repo.softDelete).not.toHaveBeenCalled();
      expect(vault.destroyVersions).not.toHaveBeenCalled();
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
