/** The daily removal of the secrets of deleted connector apps, against a real Postgres (svc-1008-06). Run via `npm run test:int`. */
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

describe('ConnectorOauthAppService — integration', () => {
  let ds: DataSource;
  const mine = `t${uuidv7().replaceAll('-', '')}`;
  const [gone, back, live] = ['gone', 'back', 'live'].map((name) => `${mine}-${name}`);

  beforeAll(async () => {
    ds = await new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: process.env.DB_NAME ?? 'kineticflux',
      entities: ENTITIES,
    }).initialize();
    installMissingOrgFilterGuard(ds);
  });
  afterAll(async () => {
    for (const vendor of [gone, back, live]) await ds.getRepository(ConnectorOauthApp).delete({ vendor });
    await ds.destroy();
  });
  afterEach(() => jest.restoreAllMocks());

  it('removes what a delete left in Vault, once, and nothing of a vendor that is registered', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const inVault = new Set<string>();
    const purged: string[] = [];
    let isDown = true;
    const vault = {
      readWithVersion: () => Promise.resolve({ value: null, version: 0 }),
      writeAtVersion: (path: string) => Promise.resolve(inVault.add(path) && 1),
      kvDeleteMetadata: (path: string) => (isDown ? Promise.reject(new Error('down')) : Promise.resolve(void (purged.push(path), inVault.delete(path)))),
    } as unknown as VaultClient;
    const apps = ds.getRepository(ConnectorOauthApp);
    const service = new ConnectorOauthAppService(apps, apps, vault, { emit: () => true } as unknown as KFEventEmitterV2);
    const actor = uuidv7();
    for (const vendor of [gone, back, live]) await service.upsert(vendor, actor, { clientSecret: 's' });
    await service.remove(gone, actor);
    await service.remove(back, actor);
    await service.upsert(back, actor, { clientSecret: 'again' });
    const ofMine = () => purged.filter((path) => path.includes(mine));

    isDown = false;
    await service.purgeDeleted();
    await service.purgeDeleted();
    expect(ofMine()).toEqual([`connector-apps/${gone}`]);
    expect([...inVault].sort()).toEqual([`connector-apps/${back}`, `connector-apps/${live}`]);
  });
});
