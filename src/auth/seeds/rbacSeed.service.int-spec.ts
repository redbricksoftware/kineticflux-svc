/**
 * roulette 2026-08-12-rbacseedserv-1-1 / -1-2 / -1-3 / -1-5 — RbacSeedService
 * against a REAL Postgres.
 *
 * The unit spec (rbacSeed.service.spec.ts) pins the grant MATRIX, and it does so
 * over hand-written repository fakes whose `upsert` re-implements what it thinks
 * `INSERT … ON CONFLICT` means. That is exactly the mocked-arbiter hazard: every
 * property this file cares about — conflict-target inference, DO UPDATE column
 * sets, soft-delete rows occupying a unique index, two boots racing on the same
 * statement — is decided by Postgres, not by the fake. So the reconciliation
 * behaviour is proven here, on a scratch testcontainer running the migration
 * that ships alongside it.
 *
 * The schema is built from the entity enums (`Object.values(PermissionENUM)` …)
 * rather than a copied literal, so adding an enum member cannot leave this
 * fixture silently behind the code it tests.
 */
import { randomUUID } from 'node:crypto';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { DataSource, IsNull, Not, Repository } from 'typeorm';
import { Permission, PermissionENUM, Role, RoleENUM, RolePermission } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { AddRolesRoleEnumUniqueIndex1780590000000 } from '../../migrations/1780590000000-AddRolesRoleEnumUniqueIndex.js';
import { installMissingOrgFilterGuard } from '../../assist/guards/missing-org-filter.guard.js';
import { RbacSeedService } from './rbacSeed.service.js';

const quoted = (values: readonly string[]): string => values.map((v) => `'${v}'`).join(',');

// Only the tables the seeder touches. Column shapes mirror InitialSchema; the
// enum types are generated from the shipped enums so a new member can't drift.
const CREATE_SCHEMA_SQL = `
  CREATE TYPE "public"."roles_roleenum_enum" AS ENUM (${quoted(Object.values(RoleENUM))});
  CREATE TYPE "public"."permissions_permissionenum_enum" AS ENUM (${quoted(Object.values(PermissionENUM))});

  CREATE TABLE public.users (
    "userId"            uuid DEFAULT uuidv7() PRIMARY KEY,
    "emailOrUserName"   character varying NOT NULL,
    name                character varying,
    "hashedPassword"    character varying,
    "tokenVersion"      integer DEFAULT 0 NOT NULL,
    "isAccountActive"   boolean DEFAULT true NOT NULL,
    "userVerified"      boolean DEFAULT true NOT NULL,
    "modifiedByUserId"  uuid,
    "deletedDate"       timestamp with time zone,
    "createdDate"       timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate"       timestamp with time zone DEFAULT now() NOT NULL
  );

  CREATE TABLE public.roles (
    "roleId"           uuid DEFAULT uuidv7() PRIMARY KEY,
    name               character varying NOT NULL,
    description        character varying,
    "roleENUM"         public.roles_roleenum_enum,
    "modifiedByUserId" uuid,
    "deletedDate"      timestamp with time zone,
    "createdDate"      timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate"      timestamp with time zone DEFAULT now() NOT NULL
  );

  CREATE TABLE public.permissions (
    "permissionId"     uuid DEFAULT uuidv7() PRIMARY KEY,
    name               character varying NOT NULL,
    description        character varying,
    "permissionENUM"   public.permissions_permissionenum_enum NOT NULL,
    "modifiedByUserId" uuid,
    "deletedDate"      timestamp with time zone,
    "createdDate"      timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate"      timestamp with time zone DEFAULT now() NOT NULL
  );
  CREATE UNIQUE INDEX "IDX_8a709db0f8de7bf896ca9c587f" ON public.permissions USING btree ("permissionENUM");

  CREATE TABLE public.role_permissions (
    "rolePermissionId" uuid DEFAULT uuidv7() PRIMARY KEY,
    "roleId"           uuid NOT NULL REFERENCES public.roles("roleId"),
    "permissionId"     uuid NOT NULL REFERENCES public.permissions("permissionId"),
    "modifiedByUserId" uuid,
    "deletedDate"      timestamp with time zone,
    "createdDate"      timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate"      timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "UQ_role_permissions_role_permission" UNIQUE ("roleId", "permissionId")
  );

  CREATE TABLE public.role_memberships (
    "roleMembershipId" uuid DEFAULT uuidv7() PRIMARY KEY,
    "roleId"           uuid NOT NULL REFERENCES public.roles("roleId"),
    "userId"           uuid NOT NULL REFERENCES public.users("userId"),
    "organizationId"   uuid,
    "isActive"         boolean DEFAULT true NOT NULL,
    "deactivatedAt"    timestamp with time zone,
    "modifiedByUserId" uuid,
    "deletedDate"      timestamp with time zone,
    "createdDate"      timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate"      timestamp with time zone DEFAULT now() NOT NULL
  );
  CREATE UNIQUE INDEX "UQ_role_memberships_active_user_role_org"
    ON public.role_memberships ("userId", "roleId", "organizationId") WHERE "isActive" = true;
  CREATE UNIQUE INDEX "UQ_role_memberships_active_user_role_platform"
    ON public.role_memberships ("userId", "roleId") WHERE "organizationId" IS NULL AND "isActive" = true;
`;

let container: StartedTestContainer;
let ds: DataSource;
let roleRepo: Repository<Role>;
let permRepo: Repository<Permission>;
let rpRepo: Repository<RolePermission>;
let sut: RbacSeedService;
let warnSpy: jest.SpyInstance;

const boot = (): Promise<void> => sut.onApplicationBootstrap();

/** Live (non-soft-deleted) grants for a built-in role, as permission enums. */
async function liveGrantsOf(roleENUM: RoleENUM): Promise<PermissionENUM[]> {
  const rows = await ds.query<Array<{ permissionENUM: PermissionENUM }>>(
    `SELECT p."permissionENUM" FROM public.role_permissions rp
       JOIN public.roles r       ON r."roleId" = rp."roleId"
       JOIN public.permissions p ON p."permissionId" = rp."permissionId"
      WHERE r."roleENUM" = $1 AND rp."deletedDate" IS NULL`,
    [roleENUM],
  );
  return rows.map((r) => r.permissionENUM);
}

async function roleIdOf(roleENUM: RoleENUM): Promise<string> {
  const row = await roleRepo.findOneOrFail({ where: { roleENUM } });
  return row.roleId;
}

async function permissionIdOf(permissionENUM: PermissionENUM): Promise<string> {
  const row = await permRepo.findOneOrFail({ where: { permissionENUM } });
  return row.permissionId;
}

beforeAll(async () => {
  container = await new GenericContainer('postgres:18-alpine')
    .withExposedPorts(5432)
    .withEnvironment({ POSTGRES_DB: 'kf_test', POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: 'password' })
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2).withStartupTimeout(60_000))
    .start();

  ds = new DataSource({
    type: 'postgres',
    host: container.getHost(),
    port: container.getMappedPort(5432),
    username: 'postgres',
    password: 'password',
    database: 'kf_test',
    // Full entity set: the seeder uses real repositories, and TypeORM needs the
    // whole relation graph resolvable to build metadata. Only the five tables
    // created above are ever queried.
    entities: ENTITIES,
    synchronize: false,
    logging: false,
  });
  await ds.initialize();
  // The seeder's role_memberships read is genuinely cross-org (a built-in role's
  // members span every org). Install the real dev guard so the `@cross-org:`
  // marker on that query is a tested contract, not an assumption.
  installMissingOrgFilterGuard(ds);
  await ds.query(CREATE_SCHEMA_SQL);

  const queryRunner = ds.createQueryRunner();
  try {
    await new AddRolesRoleEnumUniqueIndex1780590000000().up(queryRunner);
  } finally {
    await queryRunner.release();
  }

  roleRepo = ds.getRepository(Role);
  permRepo = ds.getRepository(Permission);
  rpRepo = ds.getRepository(RolePermission);
}, 180_000);

afterAll(async () => {
  if (ds?.isInitialized) await ds.destroy();
  await container?.stop();
});

beforeEach(async () => {
  await ds.query(`TRUNCATE public.role_memberships, public.role_permissions, public.permissions, public.roles, public.users CASCADE`);
  sut = new RbacSeedService(roleRepo, permRepo, rpRepo);
  warnSpy = jest.spyOn(sut['logger'], 'warn').mockImplementation(() => undefined);
  jest.spyOn(sut['logger'], 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('RbacSeedService — first boot on an empty database', () => {
  it('seeds one row per PermissionENUM and one per RoleENUM', async () => {
    await boot();

    const perms = await permRepo.find();
    const roles = await roleRepo.find();
    expect(perms).toHaveLength(Object.values(PermissionENUM).length);
    expect(roles).toHaveLength(Object.values(RoleENUM).length);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('writes grants through the scalar FK columns — every row resolves to a real role and permission', async () => {
    await boot();

    // 1-5: the payload is {roleId, permissionId}, so the FK columns must be
    // populated by the INSERT itself (no relation-object round-trip).
    const orphans = await ds.query<Array<{ count: string }>>(`SELECT count(*)::text AS count FROM public.role_permissions rp
       LEFT JOIN public.roles r ON r."roleId" = rp."roleId"
       LEFT JOIN public.permissions p ON p."permissionId" = rp."permissionId"
      WHERE r."roleId" IS NULL OR p."permissionId" IS NULL`);
    expect(orphans[0].count).toBe('0');

    const ownerGrants = await liveGrantsOf(RoleENUM.OWNER);
    expect(ownerGrants).toContain(PermissionENUM.ORGANIZATION_DELETE);
    expect(ownerGrants).not.toContain(PermissionENUM.PLATFORM_ADMIN);
  });
});

describe('RbacSeedService — repeat boots (1-1)', () => {
  it('is idempotent: a second boot inserts nothing and keeps every id stable', async () => {
    await boot();
    const before = await ds.query<Array<{ roles: string; perms: string; grants: string }>>(
      `SELECT (SELECT count(*) FROM public.roles)::text AS roles,
              (SELECT count(*) FROM public.permissions)::text AS perms,
              (SELECT count(*) FROM public.role_permissions)::text AS grants`,
    );
    const adminIdBefore = await roleIdOf(RoleENUM.ADMIN);

    await boot();

    const after = await ds.query<Array<{ roles: string; perms: string; grants: string }>>(
      `SELECT (SELECT count(*) FROM public.roles)::text AS roles,
              (SELECT count(*) FROM public.permissions)::text AS perms,
              (SELECT count(*) FROM public.role_permissions)::text AS grants`,
    );
    expect(after[0]).toEqual(before[0]);
    expect(await roleIdOf(RoleENUM.ADMIN)).toBe(adminIdBefore);
  });

  it('two seeders booting concurrently both succeed and leave exactly one row per enum', async () => {
    const other = new RbacSeedService(roleRepo, permRepo, rpRepo);
    jest.spyOn(other['logger'], 'warn').mockImplementation(() => undefined);
    jest.spyOn(other['logger'], 'log').mockImplementation(() => undefined);

    // The pre-fix find-then-save lost this race: both replicas missed on the
    // find, both INSERTed, and the loser either crashed the boot (permissions,
    // which HAS a unique index) or silently duplicated the row (roles, which
    // did not have one until the migration above).
    await Promise.all([boot(), other.onApplicationBootstrap()]);

    const dupes = await ds.query<Array<{ table: string; count: string }>>(
      `SELECT 'roles' AS table, count(*)::text AS count FROM (SELECT "roleENUM" FROM public.roles WHERE "roleENUM" IS NOT NULL GROUP BY "roleENUM" HAVING count(*) > 1) d
       UNION ALL
       SELECT 'permissions', count(*)::text FROM (SELECT "permissionENUM" FROM public.permissions GROUP BY "permissionENUM" HAVING count(*) > 1) d
       UNION ALL
       SELECT 'role_permissions', count(*)::text FROM (SELECT "roleId","permissionId" FROM public.role_permissions GROUP BY "roleId","permissionId" HAVING count(*) > 1) d`,
    );
    for (const row of dupes) expect(row.count).toBe('0');
  });

  it('a soft-deleted permission row is RESTORED rather than crashing the boot on the unique index', async () => {
    await boot();
    const permissionId = await permissionIdOf(PermissionENUM.FLOW_READ);
    await permRepo.softDelete({ permissionId });
    expect(await permRepo.findOne({ where: { permissionId } })).toBeNull();

    await boot();

    const revived = await permRepo.findOne({ where: { permissionId } });
    expect(revived).not.toBeNull();
    expect(revived?.standardFields.deletedDate ?? null).toBeNull();
    // Restored in place — not replaced by a second row that squats the enum.
    expect(await permRepo.count({ where: { permissionENUM: PermissionENUM.FLOW_READ }, withDeleted: true })).toBe(1);
  });

  it('a soft-deleted ROLE row is RESTORED rather than duplicated', async () => {
    await boot();
    const roleId = await roleIdOf(RoleENUM.OPERATOR);
    await roleRepo.softDelete({ roleId });

    await boot();

    const revived = await roleRepo.findOne({ where: { roleId } });
    expect(revived).not.toBeNull();
    expect(revived?.standardFields.deletedDate ?? null).toBeNull();
    expect(await roleRepo.count({ where: { roleENUM: RoleENUM.OPERATOR }, withDeleted: true })).toBe(1);
  });
});

describe('RbacSeedService — definition refresh (1-3)', () => {
  it('refreshes a drifted name and description on an existing row', async () => {
    await boot();
    const permissionId = await permissionIdOf(PermissionENUM.FLOW_READ);
    await permRepo.update({ permissionId }, { name: 'stale name', description: 'stale description' });
    const roleId = await roleIdOf(RoleENUM.VIEWER);
    await roleRepo.update({ roleId }, { name: 'stale role', description: 'stale role description' });

    await boot();

    const perm = await permRepo.findOneOrFail({ where: { permissionId } });
    expect(perm.name).toBe('Read Flow');
    expect(perm.description).toBe('View flows.');
    const role = await roleRepo.findOneOrFail({ where: { roleId } });
    expect(role.name).toBe('Viewer');
    expect(role.description).toBe('Read-only access to flows.');
  });

  it('carries the title-case Assist permission copy (1-4) onto an already-seeded row', async () => {
    await boot();
    const permissionId = await permissionIdOf(PermissionENUM.ASSIST_ORG_CONFIGURE);
    await permRepo.update({ permissionId }, { name: 'ASSIST_ORG_CONFIGURE' });

    await boot();

    const perm = await permRepo.findOneOrFail({ where: { permissionId } });
    expect(perm.name).toBe('Configure Organization Assist');
  });

  it('refreshing copy never changes which grants a role holds', async () => {
    await boot();
    const before = (await liveGrantsOf(RoleENUM.ADMIN)).sort();
    await permRepo.update({ permissionENUM: PermissionENUM.SECRET_MANAGE }, { name: 'drifted' });

    await boot();

    expect((await liveGrantsOf(RoleENUM.ADMIN)).sort()).toEqual(before);
  });
});

describe('RbacSeedService — grant reconciliation (1-2)', () => {
  it('REVOKES a grant that the matrix does not contain', async () => {
    await boot();
    const roleId = await roleIdOf(RoleENUM.VIEWER);
    const permissionId = await permissionIdOf(PermissionENUM.SECRET_MANAGE);
    await rpRepo.insert({ roleId, permissionId });
    expect(await liveGrantsOf(RoleENUM.VIEWER)).toContain(PermissionENUM.SECRET_MANAGE);

    await boot();

    expect(await liveGrantsOf(RoleENUM.VIEWER)).not.toContain(PermissionENUM.SECRET_MANAGE);
  });

  it('revokes by SOFT-delete — the row survives with a deletedDate for the audit trail', async () => {
    await boot();
    const roleId = await roleIdOf(RoleENUM.VIEWER);
    const permissionId = await permissionIdOf(PermissionENUM.SECRET_MANAGE);
    await rpRepo.insert({ roleId, permissionId });

    await boot();

    const row = await rpRepo.findOne({ where: { roleId, permissionId }, withDeleted: true });
    expect(row).not.toBeNull();
    expect(row?.standardFields.deletedDate).toBeInstanceOf(Date);
  });

  it('RESTORES a matrix grant that had been soft-deleted (the state the old upsert left revoked)', async () => {
    await boot();
    const roleId = await roleIdOf(RoleENUM.VIEWER);
    const permissionId = await permissionIdOf(PermissionENUM.FLOW_READ);
    await rpRepo.softDelete({ roleId, permissionId });
    expect(await liveGrantsOf(RoleENUM.VIEWER)).not.toContain(PermissionENUM.FLOW_READ);

    await boot();

    expect(await liveGrantsOf(RoleENUM.VIEWER)).toContain(PermissionENUM.FLOW_READ);
    // Restored in place, not re-inserted alongside the tombstone.
    expect(await rpRepo.count({ where: { roleId, permissionId }, withDeleted: true })).toBe(1);
  });

  it('leaves CUSTOM roles (roleENUM NULL) entirely alone', async () => {
    await boot();
    const custom = await roleRepo.save(roleRepo.create({ name: 'Flow Editor', description: 'custom', roleENUM: null }));
    const permissionId = await permissionIdOf(PermissionENUM.SECRET_MANAGE);
    await rpRepo.insert({ roleId: custom.roleId, permissionId });

    await boot();

    const rows = await rpRepo.find({ where: { roleId: custom.roleId }, withDeleted: true });
    expect(rows).toHaveLength(1);
    expect(rows[0].standardFields.deletedDate ?? null).toBeNull();
  });

  it('converges: a full matrix reconciliation leaves the live grant set exactly equal to the matrix', async () => {
    await boot();
    // Perturb in both directions at once.
    const viewerId = await roleIdOf(RoleENUM.VIEWER);
    await rpRepo.insert({ roleId: viewerId, permissionId: await permissionIdOf(PermissionENUM.FLOW_EDIT) });
    await rpRepo.softDelete({ roleId: viewerId, permissionId: await permissionIdOf(PermissionENUM.FLOW_READ) });

    await boot();

    const live = (await liveGrantsOf(RoleENUM.VIEWER)).sort();
    expect(live).toEqual([PermissionENUM.ORGANIZATION_READ, PermissionENUM.FLOW_READ, PermissionENUM.DASHBOARD_VIEW, PermissionENUM.PRO_SERVICE_QUOTE_VIEW].sort());
  });

  it('a steady-state boot revokes nothing (no false positives against the seeded matrix)', async () => {
    await boot();
    await boot();

    const tombstones = await rpRepo.count({ where: { standardFields: { deletedDate: Not(IsNull()) } }, withDeleted: true });
    expect(tombstones).toBe(0);
  });
});

describe('RbacSeedService — revocation invalidates outstanding access tokens', () => {
  // Raw SQL rather than the User/RoleMembership repositories: the fixture DDL
  // above carries only the columns the seeder itself reads or writes, and a
  // repository `save()` would INSERT the entity's full column list.
  async function memberOf(roleENUM: RoleENUM, isActive = true): Promise<string> {
    const userId = randomUUID();
    await ds.query(`INSERT INTO public.users ("userId", "emailOrUserName", "name") VALUES ($1, $2, 'Member')`, [userId, `${userId}@example.test`]);
    await ds.query(`INSERT INTO public.role_memberships ("roleId", "userId", "organizationId", "isActive") VALUES ($1, $2, $3, $4)`, [await roleIdOf(roleENUM), userId, randomUUID(), isActive]);
    return userId;
  }

  async function tokenVersionOf(userId: string): Promise<number> {
    const rows = await ds.query<Array<{ tokenVersion: number }>>(`SELECT "tokenVersion" FROM public.users WHERE "userId" = $1`, [userId]);
    return rows[0].tokenVersion;
  }

  it('bumps tokenVersion for active members of a role that lost a permission', async () => {
    await boot();
    const active = await memberOf(RoleENUM.VIEWER);
    const inactive = await memberOf(RoleENUM.VIEWER, false);
    const unrelated = await memberOf(RoleENUM.MEMBER);
    await rpRepo.insert({ roleId: await roleIdOf(RoleENUM.VIEWER), permissionId: await permissionIdOf(PermissionENUM.SECRET_MANAGE) });

    await boot();

    expect(await tokenVersionOf(active)).toBe(1);
    expect(await tokenVersionOf(inactive)).toBe(0);
    expect(await tokenVersionOf(unrelated)).toBe(0);
  });

  it('does NOT bump tokenVersion when the boot revoked nothing', async () => {
    await boot();
    const userId = await memberOf(RoleENUM.VIEWER);

    await boot();

    expect(await tokenVersionOf(userId)).toBe(0);
  });

  // M-F1: the stale-grant soft-delete and the compensating tokenVersion bump
  // commit or roll back TOGETHER. If the bump fails mid-reconcile, the revoke
  // must NOT persist — otherwise the permission is revoked in the DB while
  // outstanding tokens still honour it, and because a tombstoned grant never
  // re-enters `stale` (it requires deletedDate == null) no later boot could
  // recover the missing bump. Rollback is a Postgres property the unit fakes
  // cannot arbitrate, so the invariant is proven here.
  it('rolls the soft-delete back when the tokenVersion bump throws mid-reconcile — a grant is never revoked without its bump (M-F1)', async () => {
    await boot();
    const roleId = await roleIdOf(RoleENUM.VIEWER);
    const permissionId = await permissionIdOf(PermissionENUM.SECRET_MANAGE);
    await rpRepo.insert({ roleId, permissionId }); // a stale grant the next boot will try to revoke
    const member = await memberOf(RoleENUM.VIEWER); // active member → tokenVersion bump target
    expect(await liveGrantsOf(RoleENUM.VIEWER)).toContain(PermissionENUM.SECRET_MANAGE);

    // Force the increment INSIDE the revoke transaction to fail. It is the only
    // increment in the whole boot, so nothing else is disturbed.
    const incrementSpy = jest.spyOn(Repository.prototype, 'increment').mockRejectedValue(new Error('rbac-boom'));
    await expect(boot()).rejects.toThrow('rbac-boom');
    incrementSpy.mockRestore();

    // Rolled back: the grant is still LIVE (not tombstoned) and the member's
    // tokenVersion is untouched — the invariant "revoked ⇒ bumped" held.
    expect(await liveGrantsOf(RoleENUM.VIEWER)).toContain(PermissionENUM.SECRET_MANAGE);
    const row = await rpRepo.findOne({ where: { roleId, permissionId }, withDeleted: true });
    expect(row?.standardFields.deletedDate ?? null).toBeNull();
    expect(await tokenVersionOf(member)).toBe(0);

    // The next boot cleanly RETRIES revoke+bump together.
    await boot();
    expect(await liveGrantsOf(RoleENUM.VIEWER)).not.toContain(PermissionENUM.SECRET_MANAGE);
    expect(await tokenVersionOf(member)).toBe(1);
  });
});
