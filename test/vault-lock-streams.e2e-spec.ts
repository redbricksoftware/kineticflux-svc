import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getDataSourceToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { Connector, ConnectorInstance, OrganizationVault, OrgVaultStatusENUM, SecretKindENUM, SecretRef, Trigger, TriggerKindENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { ConnectorInstanceInternalService } from '../src/connectors/internal/connectorInstanceInternal.service.js';
import { VaultLockService } from '../src/orgVault/services/vaultLock.service.js';
import { TriggerStreamRuntime } from '../src/triggers/services/triggerStreamRuntime.service.js';
import { deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from './helpers/seedFixtures.js';

/** svc-903-03: an open consumer holds decrypted credentials, so a vault lock has to close it (ruling D14). */
describe('Locking a vault while streams run (e2e, two servers)', () => {
  let a: INestApplication;
  let b: INestApplication;
  let ds: DataSource;
  const orgs: SeededFixture[] = [];
  let locked: SeededFixture;
  let other: SeededFixture;
  /** Per server: the triggers that are being consumed now. */
  const open = { a: new Set<string>(), b: new Set<string>() };

  const boot = async (name: 'a' | 'b'): Promise<INestApplication> => {
    const app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
    jest.spyOn(app.get(ConnectorInstanceInternalService, { strict: false }), 'resolveCredentialsEnvelope').mockResolvedValue({ creds: 'decrypted' } as never);
    app.get(TriggerStreamRuntime, { strict: false }).registerStreamFunction('lock-test', 'Fake', ({ config }) => {
      const triggerId = config['triggerId'] as string;
      open[name].add(triggerId);
      return Promise.resolve({ stop: () => Promise.resolve(void open[name].delete(triggerId)), done: new Promise<void>(() => undefined) });
    });
    await app.init();
    return app;
  };

  /** A stream trigger on its own flow vertex; `secret` says whether its connection has one. */
  async function seedStream(org: SeededFixture, vertexId: string, secret: boolean | null): Promise<string> {
    const organizationId = org.org.organizationId;
    let connectorInstanceId: string | undefined;
    if (secret !== null) {
      const refs = ds.getRepository(SecretRef);
      const ref = secret ? await refs.save(refs.create({ organizationId, name: vertexId, kind: SecretKindENUM.API_KEY, vaultPath: `e2e/${vertexId}`, createdByUserId: org.seedUserId } as Partial<SecretRef>)) : null;
      const { connectorId } = await ds.getRepository(Connector).findOneByOrFail({ vendor: 'kafka' });
      const instances = ds.getRepository(ConnectorInstance);
      ({ connectorInstanceId } = await instances.save(instances.create({ organizationId, connectorId, name: vertexId, secretRefId: ref?.secretRefId ?? null } as Partial<ConnectorInstance>)));
    }
    const triggers = ds.getRepository(Trigger);
    const config = { vendor: 'lock-test', componentName: 'Fake', ...(connectorInstanceId ? { connectorInstanceId } : {}) };
    return (await triggers.save(triggers.create({ organizationId, flowId: org.flow.flowId, vertexId, kind: TriggerKindENUM.STREAMING, name: vertexId, enabled: true, config } as Partial<Trigger>))).triggerId;
  }

  const reconcile = (): Promise<unknown> => Promise.all([a, b].map((app) => app.get(TriggerStreamRuntime, { strict: false }).reconcile()));
  const until = async (done: () => boolean): Promise<void> => {
    for (let i = 0; i < 60 && !done(); i++) await new Promise((r) => setTimeout(r, 50));
  };

  beforeAll(async () => {
    a = await boot('a');
    b = await boot('b');
    ds = a.get(DataSource);
    for (let i = 0; i < 2; i++) {
      const org = await seedOrgAndFlow(ds);
      orgs.push(org);
      await ds.getRepository(OrganizationVault).insert({ organizationId: org.org.organizationId, status: OrgVaultStatusENUM.ACTIVE, kekVersion: 1, transitKeyName: 'e2e' });
    }
    [locked, other] = orgs;
  });
  afterAll(async () => {
    for (const { org } of orgs) {
      const { organizationId } = org;
      await ds.getRepository(Trigger).delete({ organizationId });
      await ds.getRepository(ConnectorInstance).delete({ organizationId });
      await ds.getRepository(SecretRef).delete({ organizationId });
      await ds.getRepository(OrganizationVault).delete({ organizationId });
      await deleteSeededOrg(ds, organizationId);
    }
    await a?.close();
    await b?.close();
  });

  it('closes the ones that use a secret, on every server and without waiting for the sweep, until the vault is unlocked', async () => {
    const withSecret = await seedStream(locked, 'secret', true);
    const keep = [await seedStream(locked, 'plain', false), await seedStream(locked, 'none', null), await seedStream(other, 'secret', true)];
    const all = [withSecret, ...keep].sort();
    await reconcile();
    expect([[...open.a].sort(), [...open.b].sort()]).toEqual([all, all]);

    const vaults = a.get(VaultLockService, { strict: false });
    await vaults.lock(locked.org.organizationId);
    await until(() => !open.a.has(withSecret) && !open.b.has(withSecret));
    expect([[...open.a].sort(), [...open.b].sort()]).toEqual([[...keep].sort(), [...keep].sort()]);

    await reconcile();
    expect(open.a.has(withSecret)).toBe(false);

    await vaults.unlock(locked.org.organizationId, 1);
    await reconcile();
    expect([[...open.a].sort(), [...open.b].sort()]).toEqual([all, all]);
  });

  it('are found on the primary: a replica that lags does not know of a lock yet', async () => {
    const replicas = [a, b].map((app) => jest.spyOn(app.get<DataSource>(getDataSourceToken('read')).getRepository(Trigger), 'createQueryBuilder'));
    const primaries = [a, b].map((app) => jest.spyOn(app.get(DataSource).getRepository(Trigger), 'createQueryBuilder'));
    await reconcile();
    for (const primary of primaries) expect(primary).toHaveBeenCalled();
    for (const replica of replicas) expect(replica).not.toHaveBeenCalled();
  });
});
