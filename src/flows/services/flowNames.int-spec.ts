import { randomUUID } from 'node:crypto';
import { DataSource, type ObjectLiteral, type Repository } from 'typeorm';
import { Flow, FlowTodoItem, FlowTodoKindENUM, FlowVersion, Organization, Permission, Role, RoleENUM, RoleMembership, RolePermission, User } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { RbacSeedService } from '../../auth/seeds/rbacSeed.service.js';
import { MIGRATIONS } from '../../migrations/index.js';
import { FlowTodosService } from '../../flow-todos/services/flow-todos.service.js';
import { FlowService } from './flow.service.js';

/**
 * Real-Postgres proof of whose name a flow (web-046-06) and its to-do list
 * (svc-937-01) carry: people of the flow's own organization, and nobody else.
 *
 * Runs in an ISOLATED throwaway database on the configured server. Run via
 * `npm run test:int`.
 */
const pg = {
  type: 'postgres' as const,
  host: process.env.DB_HOST ?? 'localhost',
  port: Number(process.env.DB_PORT ?? 5432),
  username: process.env.DB_USER ?? 'postgres',
  password: process.env.DB_PASSWORD ?? 'postgres',
};

type Membership = { isActive: boolean; elsewhere?: boolean; platform?: boolean };

describe('the names on a flow (real DB)', () => {
  const database = `kfsvc_names_${randomUUID().replace(/-/g, '')}`;
  let adminDs: DataSource;
  let ds: DataSource;

  beforeAll(async () => {
    adminDs = new DataSource({ ...pg, database: 'postgres', logging: false });
    await adminDs.initialize();
    await adminDs.query(`CREATE DATABASE "${database}"`);
    ds = new DataSource({ ...pg, database, entities: ENTITIES, migrations: MIGRATIONS, synchronize: false, logging: false });
    await ds.initialize();
    await ds.runMigrations({ transaction: 'each' });
    await new RbacSeedService(ds.getRepository(Role), ds.getRepository(Permission), ds.getRepository(RolePermission)).onApplicationBootstrap();
  }, 180_000);

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
    if (!adminDs?.isInitialized) return;
    await adminDs.query(`DROP DATABASE IF EXISTS "${database}"`);
    await adminDs.destroy();
  });

  const add = <T extends ObjectLiteral>(repo: Repository<T>, row: object): Promise<T> => repo.save(repo.create(row as T));
  const createOrg = async (): Promise<string> => (await add(ds.getRepository(Organization), { name: 'Test Org', slug: randomUUID(), isActive: true })).organizationId;

  /** Reads a flow that this person locked, whose draft they saved and on whose list they work; gives the names, and what the 409s say. */
  async function namesFor(user: { name?: string; nameIsEmail?: boolean; deleted?: boolean }, memberships: Membership[]) {
    const organizationId = await createOrg();
    const emailOrUserName = `${randomUUID()}@example.com`;
    const { userId } = await add(ds.getRepository(User), { emailOrUserName, name: user.nameIsEmail ? ` ${emailOrUserName.toUpperCase()}` : (user.name ?? 'Ada Lovelace'), isAccountActive: true, tokenVersion: 0 });
    for (const { isActive, elsewhere, platform } of memberships) {
      const { roleId } = await ds.getRepository(Role).findOneByOrFail({ roleENUM: platform ? RoleENUM.PLATFORM_ADMIN : RoleENUM.MEMBER });
      await ds.getRepository(RoleMembership).insert({ userId, organizationId: platform ? null : elsewhere ? await createOrg() : organizationId, roleId, isActive });
    }
    if (user.deleted) await ds.query('UPDATE users SET "deletedDate" = now() WHERE "userId" = $1', [userId]);

    const flows = ds.getRepository(Flow);
    const { flowId } = await add(flows, { organizationId, name: 'Flow', isActive: true, isLocked: true, lockedByUserId: userId, lockedAt: new Date() });
    const data = { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
    const { flowVersionId } = await add(ds.getRepository(FlowVersion), { flowId, organizationId, versionNumber: 1, data, createdByUserId: userId });
    await flows.update({ flowId, organizationId }, { draftVersionId: flowVersionId });

    const none = {} as never;
    const secretRefs = { transactionWithNewSecrets: (_org: string, _opts: object, _actor: string, work: (em: unknown, secrets: unknown) => Promise<unknown>) => ds.transaction((em) => work(em, {})) };
    const sut = new FlowService(flows, ds.getRepository(FlowVersion), ds, none, none, none, none, none, none, secretRefs as never);
    const refusal = async (): Promise<Record<string, unknown>> => {
      const error = await sut.update(organizationId, flowId, { data, expectedVersionId: randomUUID() }, randomUUID()).then(
        () => undefined,
        (e: { getResponse: () => Record<string, unknown> }) => e,
      );
      if (!error) throw new Error('expected the save to be refused');
      return error.getResponse();
    };
    const read = await sut.findForEditor(organizationId, flowId);
    const locked = await refusal();
    await flows.update({ flowId, organizationId }, { isLocked: false });
    const stale = await refusal();
    expect([locked.code, stale.code]).toEqual(['FLOW_LOCKED', 'FLOW_VERSION_STALE']);
    const todos = ds.getRepository(FlowTodoItem);
    const list = new FlowTodosService(todos, todos, flows, { emit: () => undefined } as never);
    const scope = { organizationId, flowId, actorUserId: userId };
    const made = await list.create({ ...scope, body: { text: 'x', kind: FlowTodoKindENUM.TODO } });
    const done = await list.update({ ...scope, flowTodoItemId: made.flowTodoItemId, body: { completed: true } });
    const [listed] = await list.list(scope);
    const onList = [made.createdByName, done.createdByName, done.completedByName, listed?.createdByName, listed?.completedByName].map((name) => name || null);

    const names = [...onList, read.lockedByName, read.draftVersion?.createdByName, locked.lockedByName, stale.updatedByName];
    expect(new Set(names).size).toBe(1);
    return names[0];
  }

  const member = { isActive: true };
  it.each<[string, string | null, Parameters<typeof namesFor>]>([
    ['a member', 'Ada Lovelace', [{}, [member]]],
    ['somebody who left the organization, whose work is still in it', 'Ada Lovelace', [{}, [{ isActive: false }]]],
    ['somebody who left and came back', 'Ada Lovelace', [{}, [{ isActive: false }, member]]],
    ['a deleted user', null, [{ deleted: true }, [member]]],
    ['a member without a name, whose e-mail address is for administrators only', null, [{ name: ' ' }, [member]]],
    ['a member whose name is the e-mail address', null, [{ nameIsEmail: true }, [member]]],
    ['a member of another organization only', null, [{}, [{ isActive: true, elsewhere: true }]]],
    ['the staff of the platform', null, [{}, [{ isActive: true, platform: true }]]],
  ])('of %s: %s', async (_who, expected, args) => {
    expect(await namesFor(...args)).toBe(expected);
  });
});
