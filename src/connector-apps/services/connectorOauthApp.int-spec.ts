/** What two servers do with the secrets of connector apps, against a real Postgres (svc-1008-06). Run via `npm run test:int`. */
import { config as loadEnv } from 'dotenv';
loadEnv();

import { Logger } from '@nestjs/common';
import { ConnectorOauthApp, uuidv7 } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import { ENTITIES } from '../../app.module.js';
import { installMissingOrgFilterGuard } from '../../assist/guards/missing-org-filter.guard.js';
import type { VaultClient } from '../../secretRefs/services/vault.client.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { ConnectorOauthAppService } from './connectorOauthApp.service.js';

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Keeps values as KV v2 does: a write names the version it follows, and destroyed versions still count. */
class FakeVault {
  readonly paths = new Map<string, { value: string | null; writtenAt: Date }[]>();
  /** Runs before an operation is carried out, and can refuse it. */
  before: (operation: 'write' | 'destroy', carryOut: () => void) => Promise<void> = () => wait(1);

  async readWithVersion(path: string) {
    await wait(1);
    const versions = this.paths.get(path) ?? [];
    return { value: null, writtenAt: null, ...versions.at(-1), version: versions.length };
  }
  async writeAtVersion(path: string, value: string, version: number) {
    const carryOut = () => {
      const versions = this.paths.get(path) ?? [];
      if (versions.length !== version) return null;
      this.paths.set(path, [...versions, { value, writtenAt: new Date() }]);
      return version + 1;
    };
    await this.before('write', carryOut);
    return carryOut();
  }
  async destroyVersions(path: string, numbers: number[]) {
    const carryOut = () => this.paths.get(path)?.forEach((version, index) => numbers.includes(index + 1) && (version.value = null));
    await this.before('destroy', carryOut);
    carryOut();
  }
  secretOf(vendor: string): unknown {
    const value = this.paths.get(`connector-apps/${vendor}`)?.at(-1)?.value;
    return value ? (JSON.parse(value) as { clientSecret?: string }).clientSecret : undefined;
  }
}

describe('ConnectorOauthAppService — integration', () => {
  let servers: DataSource[];
  const vendors: string[] = [];
  const actor = uuidv7();
  const newVendor = () => {
    vendors.push(`t${uuidv7().replaceAll('-', '')}`);
    return vendors.at(-1)!;
  };
  const apps = () => servers[0].getRepository(ConnectorOauthApp);

  beforeAll(async () => {
    const open = () =>
      new DataSource({
        type: 'postgres',
        host: process.env.DB_HOST ?? 'localhost',
        port: Number(process.env.DB_PORT ?? 5432),
        username: process.env.DB_USER ?? 'postgres',
        password: process.env.DB_PASSWORD ?? 'postgres',
        database: process.env.DB_NAME ?? 'kineticflux',
        entities: ENTITIES,
      }).initialize();
    servers = [await open(), await open()];
    for (const ds of servers) installMissingOrgFilterGuard(ds);
  });
  afterAll(async () => {
    for (const vendor of vendors) await apps().delete({ vendor });
    for (const ds of servers) await ds.destroy();
  });

  let vault: FakeVault;
  let a: ConnectorOauthAppService, b: ConnectorOauthAppService;
  beforeEach(() => {
    for (const level of ['error', 'warn'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    vault = new FakeVault();
    [a, b] = servers.map((ds) => new ConnectorOauthAppService(ds.getRepository(ConnectorOauthApp), ds.getRepository(ConnectorOauthApp), vault as unknown as VaultClient, { emit: () => true } as unknown as KFEventEmitterV2));
  });
  afterEach(() => jest.restoreAllMocks());

  it('removes what a delete left in Vault, and nothing of a vendor that is registered', async () => {
    const [gone, back, live] = [newVendor(), newVendor(), newVendor()];
    for (const vendor of [gone, back, live]) await a.upsert(vendor, actor, { clientSecret: 's' });
    vault.before = () => Promise.reject(new Error('down'));
    await a.remove(gone, actor);
    await a.remove(back, actor);
    vault.before = () => wait(1);
    await a.upsert(back, actor, { clientSecret: 'again' });
    expect(vault.secretOf(gone)).toBe('s');

    await a.purgeDeleted();
    expect([gone, back, live].map((vendor) => vault.secretOf(vendor))).toEqual([undefined, 'again', 's']);
    const destroy = jest.spyOn(vault, 'destroyVersions');
    await a.purgeDeleted();
    expect(destroy.mock.calls.filter(([path]) => vendors.some((vendor) => path.endsWith(vendor)))).toEqual([]);
  });

  it('a removal that Vault carries out late leaves a registration made since', async () => {
    const vendor = newVendor();
    await a.upsert(vendor, actor, { clientSecret: 'old' });
    let late = (): void => undefined;
    vault.before = (_operation, carryOut) => ((late = carryOut), Promise.reject(new Error('timed out')));
    await a.remove(vendor, actor);
    vault.before = () => wait(1);
    await b.upsert(vendor, actor, { clientSecret: 'new' });
    late();
    expect(vault.secretOf(vendor)).toBe('new');
  });

  it('somebody registers between the delete and its purge: the new secrets stay', async () => {
    const vendor = newVendor();
    await a.upsert(vendor, actor, { clientSecret: 'old' });
    const inside = a as unknown as { purgeIfDeleted: (...args: unknown[]) => Promise<void> };
    const purge = inside.purgeIfDeleted.bind(a);
    jest.spyOn(inside, 'purgeIfDeleted').mockImplementation(async (...args) => {
      await b.upsert(vendor, actor, { clientSecret: 'new' });
      return purge(...args);
    });
    await a.remove(vendor, actor);
    expect([await apps().existsBy({ vendor }), vault.secretOf(vendor)]).toEqual([true, 'new']);
  });

  it('what the undo of a first registration could not destroy is found by the daily job, and the vendor can be registered again', async () => {
    const [left, again] = [newVendor(), newVendor()];
    vault.before = (operation) => (operation === 'destroy' ? Promise.reject(new Error('down')) : wait(1));
    for (const vendor of [left, again]) await expect(a.upsert(vendor, actor, { clientSecret: 's', redirectUri: 'x\u0000y' })).rejects.toThrow();
    vault.before = () => wait(1);
    expect(vault.paths.get(`connector-apps/${left}`)?.[0].value).toContain('"s"');
    await b.upsert(again, actor, { clientSecret: 'again' });
    await b.purgeDeleted();
    expect(vault.paths.get(`connector-apps/${left}`)?.map(({ value }) => value)).toEqual([null, null]);
    expect(await apps().existsBy({ vendor: left })).toBe(false);
    expect(vault.secretOf(again)).toBe('again');
  });

  it('a first registration that Vault stores late does not come back after it was undone', async () => {
    const vendor = newVendor();
    let late = (): void => undefined;
    vault.before = (_operation, carryOut) => ((late = carryOut), (vault.before = () => wait(1)), Promise.reject(new Error('timed out')));
    await expect(a.upsert(vendor, actor, { clientSecret: 'late' })).rejects.toThrow('timed out');
    late();
    expect([...vault.paths.values()].flat().map(({ value }) => value)).toEqual([null]);
  });

  it('an older database beside a newer Vault does not remove what is in use elsewhere', async () => {
    const vendor = newVendor();
    await a.upsert(vendor, actor, { clientSecret: 'first' });
    vault.before = () => Promise.reject(new Error('down'));
    await a.remove(vendor, actor);
    vault.before = () => wait(1);
    const { standardFields } = await apps().findOneOrFail({ where: { vendor }, withDeleted: true });
    await a.upsert(vendor, actor, { clientSecret: 'in use' });
    await apps().update({ vendor }, { standardFields: { deletedDate: standardFields.deletedDate } });
    await a.purgeDeleted();
    expect(vault.secretOf(vendor)).toBe('in use');
  });

  it('the same form at two servers: when Vault refuses the first write, the second one keeps its secrets', async () => {
    let wonByOne = 0;
    for (let round = 0; round < 25; round++) {
      const vendor = newVendor();
      let isFirst = true;
      vault.before = async (operation) => {
        if (operation !== 'write' || !isFirst) return;
        isFirst = false;
        await wait(30 + (round % 10) * 5);
        throw new Error('refused');
      };
      const results = await Promise.allSettled([a, b].map((server) => server.upsert(vendor, actor, { clientSecret: 's' })));
      if (results.filter(({ status }) => status === 'fulfilled').length === 1) wonByOne++;
      expect(vault.secretOf(vendor)).toBe('s');
    }
    expect(wonByOne).toBe(25);
  }, 60_000);

  it('changes, removals and the daily job on two servers: who is registered has secrets, and nobody else', async () => {
    const vendor = newVendor();
    for (let round = 0; round < 15; round++) {
      await Promise.allSettled([a.upsert(vendor, actor, { clientSecret: `a${round}` }), b.remove(vendor, actor), a.purgeDeleted(), b.purgeDeleted(), b.upsert(vendor, actor, { clientSecret: `b${round}` })]);
      expect(vault.secretOf(vendor) !== undefined).toBe(await apps().existsBy({ vendor }));
    }
  }, 60_000);
});
