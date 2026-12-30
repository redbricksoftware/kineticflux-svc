import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { AssistModeENUM, Organization, PermissionENUM } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import { migrateDatabase } from '../../../test/helpers/migrateDatabase.js';
import { AssistConfigService } from '../../assist-config/services/assist-config.service.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { ENTITIES } from '../../entities.js';
import { buildPgConnection } from '../../shared/config/dbConnection.js';
import { OrganizationService } from './organization.service.js';
import { ALLOW_MULTIPLE_ORGANIZATIONS_ENV, OrganizationLimitService } from './organizationLimit.service.js';

/** On a database of its own, because the shared one keeps organizations of other tests. */
describe('One organization per installation (real Postgres)', () => {
  const database = `kineticflux_svc_test_one_org_${randomUUID().slice(0, 8)}`;
  const actor = { userId: randomUUID() };
  const staff = { sub: actor.userId, userPermissions: [{ organizationId: null, permissions: [PermissionENUM.PLATFORM_ADMIN] }] } as unknown as RequestUser;
  const setting = process.env[ALLOW_MULTIPLE_ORGANIZATIONS_ENV];
  let admin: DataSource;
  let ds: DataSource;

  /** One svc. `nameIn` runs in the transaction of `create`, after the organization was written. */
  function svc(allowMultiple = false, nameIn: () => Promise<void> = () => Promise.resolve()): OrganizationService {
    process.env[ALLOW_MULTIPLE_ORGANIZATIONS_ENV] = String(allowMultiple);
    const orgs = ds.getRepository(Organization);
    const nothing = { provisionOrg: () => Promise.resolve(), auditPlatformAction: () => Promise.resolve(), emit: () => true } as never;
    return new OrganizationService(orgs, orgs, {} as never, nothing, ds, nothing, nothing, { nameIn } as never, new OrganizationLimitService(orgs));
  }
  const create = (by: OrganizationService, name: string) => by.create({ name, firstOwnerEmail: 'owner@example.test' }, actor);
  const names = async () => (await ds.getRepository(Organization).find({ order: { name: 'ASC' } })).map((o) => o.name);
  const waiting = async (): Promise<boolean> => (await ds.query<unknown[]>(`SELECT 1 FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE d.datname = current_database() AND l.locktype = 'advisory' AND NOT l.granted`)).length > 0;

  /** Creates `first` and, while its transaction is still open, `second`. Goes on when `second` waits for `first`, or is done without waiting. */
  async function createBoth(endOfFirst: () => void = () => undefined): Promise<PromiseSettledResult<Organization>[]> {
    let second: Promise<Organization> | undefined;
    let secondIsDone = false;
    const first = create(
      svc(false, async () => {
        second = create(svc(), 'second');
        const done = () => void (secondIsDone = true);
        second.then(done, done);
        while (!secondIsDone && !(await waiting())) await new Promise((resolve) => setTimeout(resolve, 10));
        endOfFirst();
      }),
      'first',
    );
    const [firstResult] = await Promise.allSettled([first]);
    return [firstResult, ...(await Promise.allSettled([second!]))];
  }

  beforeAll(async () => {
    const connection = { ...buildPgConnection('primary'), type: 'postgres' as const };
    admin = await new DataSource(connection).initialize();
    await admin.query(`CREATE DATABASE "${database}"`);
    await migrateDatabase({ DB_NAME: database, DB_READ_NAME: database });
    ds = await new DataSource({ ...connection, database, entities: ENTITIES, synchronize: false }).initialize();
  });
  afterEach(() => ds.query(`DELETE FROM "organizations"`));
  afterAll(async () => {
    process.env[ALLOW_MULTIPLE_ORGANIZATIONS_ENV] = setting;
    if (ds?.isInitialized) await ds.destroy();
    if (!admin?.isInitialized) return;
    await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await admin.destroy();
  });

  it('two creations at the same moment give exactly one organization', async () => {
    const [first, second] = await createBoth();
    expect(await names()).toEqual(['first']);
    expect(first.status).toBe('fulfilled');
    expect(second).toMatchObject({ status: 'rejected', reason: { status: 409, response: { code: 'SINGLE_ORGANIZATION_ONLY' } } });
  });

  it('many creations at the same moment give exactly one organization', async () => {
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => create(svc(), `org ${i}`)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await names()).toHaveLength(1);
  });

  it('a creation that is rolled back leaves room for the one that waited', async () => {
    const [first, second] = await createBoth(() => {
      throw new Error('no such owner');
    });
    expect([first.status, second.status]).toEqual(['rejected', 'fulfilled']);
    expect(await names()).toEqual(['second']);
  });

  it('a suspended organization counts, so suspending, creating and reactivating does not give two', async () => {
    const { organizationId } = await create(svc(), 'first');
    await svc().update(staff, organizationId, { isActive: false });
    await expect(create(svc(), 'second')).rejects.toMatchObject({ status: 409 });
    await expect(svc().update(staff, organizationId, { isActive: true })).resolves.toMatchObject({ isActive: true });
  });

  it('a deleted organization does not count', async () => {
    const { organizationId } = await create(svc(), 'first');
    await svc().softDelete(organizationId, actor.userId);
    await create(svc(), 'second');
    expect(await names()).toEqual(['second']);
  });

  it('several that exist already can still be suspended and reactivated, but none can be added', async () => {
    const { organizationId } = await create(svc(true), 'first');
    await create(svc(true), 'second');
    await svc().update(staff, organizationId, { isActive: false });
    await expect(svc().update(staff, organizationId, { isActive: true })).resolves.toMatchObject({ isActive: true });
    await expect(create(svc(), 'third')).rejects.toMatchObject({ status: 409 });
    expect(await names()).toEqual(['first', 'second']);
  });

  it('saving the Assist settings of an organization that is being deleted does not bring it back', async () => {
    const { organizationId } = await create(svc(), 'first');
    const orgs = ds.getRepository(Organization);
    const deletedAfterReading = {
      findOne: async () => {
        const org = await orgs.findOneByOrFail({ organizationId });
        await svc().softDelete(organizationId, actor.userId);
        return org;
      },
      save: orgs.save.bind(orgs),
      update: orgs.update.bind(orgs),
    };
    const none = {} as never;
    const assist = new AssistConfigService(none, none, none, { findOne: () => Promise.resolve(null) } as never, none, { emit: () => true } as never, none, none, none, deletedAfterReading as never, ds, none, none);
    await assist.updateOrgConfig(organizationId, actor.userId, [PermissionENUM.ASSIST_PLATFORM_CONFIGURE], { mode: AssistModeENUM.DISABLED });
    expect(await names()).toEqual([]);
  });
});
