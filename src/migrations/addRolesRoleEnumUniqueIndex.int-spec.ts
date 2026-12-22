/**
 * roulette 2026-08-12-rbacseedserv-1-1 — proves the real migration
 * (AddRolesRoleEnumUniqueIndex1780590000000) both DEDUPLICATES pre-existing
 * duplicate built-in role rows and installs the unique index that makes
 * RbacSeedService.seedRoles()'s `ON CONFLICT ("roleENUM")` upsert legal.
 *
 * Runs against an isolated scratch Postgres testcontainer (pinned to 18 — the
 * `uuidv7()` PK default is a Postgres 18 core built-in, exactly as production
 * uses it) rather than the shared dev/test DB. The schema is created as
 * InitialSchema originally shipped it (roles WITHOUT any uniqueness on
 * "roleENUM"), so `up()` is exercised against a pre-migration table the same way
 * it runs against an existing deployment. The migration CLASS is imported and
 * invoked — a drift between the file and this test fails the drift rather than
 * passing around it.
 */
import { randomUUID } from 'node:crypto';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { DataSource, QueryRunner } from 'typeorm';
import { AddRolesRoleEnumUniqueIndex1780590000000 } from './1780590000000-AddRolesRoleEnumUniqueIndex.js';

// The pre-migration shape, exactly as InitialSchema ships it: `roles."roleENUM"`
// is a NULLABLE enum column with NO unique index, plus the two tables that carry
// an FK onto roles."roleId" and their own uniqueness (which the dedup step has to
// respect when it repoints child rows off a losing duplicate).
const CREATE_SCHEMA_SQL = `
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'roles_roleenum_enum') THEN
      CREATE TYPE "public"."roles_roleenum_enum" AS ENUM (
        'VIEWER','MEMBER','OPERATOR','ADMIN','OWNER','PLATFORM_ADMIN','SUPER_ADMIN'
      );
    END IF;
  END $$;

  CREATE TABLE IF NOT EXISTS public.roles (
    "roleId"      uuid DEFAULT uuidv7() PRIMARY KEY,
    name          character varying NOT NULL,
    description   character varying,
    "roleENUM"    public.roles_roleenum_enum,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() NOT NULL
  );

  CREATE TABLE IF NOT EXISTS public.permissions (
    "permissionId"   uuid DEFAULT uuidv7() PRIMARY KEY,
    name             character varying NOT NULL,
    "permissionENUM" character varying NOT NULL
  );

  CREATE TABLE IF NOT EXISTS public.role_permissions (
    "rolePermissionId" uuid DEFAULT uuidv7() PRIMARY KEY,
    "roleId"           uuid NOT NULL REFERENCES public.roles("roleId"),
    "permissionId"     uuid NOT NULL REFERENCES public.permissions("permissionId"),
    "deletedDate"      timestamp with time zone,
    CONSTRAINT "UQ_role_permissions_role_permission" UNIQUE ("roleId", "permissionId")
  );

  CREATE TABLE IF NOT EXISTS public.role_memberships (
    "roleMembershipId" uuid DEFAULT uuidv7() PRIMARY KEY,
    "roleId"           uuid NOT NULL REFERENCES public.roles("roleId"),
    "userId"           uuid NOT NULL,
    "organizationId"   uuid,
    "isActive"         boolean DEFAULT true NOT NULL,
    CONSTRAINT "UQ_role_memberships_user_role_org" UNIQUE ("userId", "roleId", "organizationId")
  );
  CREATE UNIQUE INDEX IF NOT EXISTS "UQ_role_memberships_user_role_platform"
    ON public.role_memberships ("userId", "roleId") WHERE "organizationId" IS NULL;
`;

let container: StartedTestContainer;
let ds: DataSource;

async function runMigration(): Promise<void> {
  const migration = new AddRolesRoleEnumUniqueIndex1780590000000();
  const queryRunner: QueryRunner = ds.createQueryRunner();
  try {
    await migration.up(queryRunner);
  } finally {
    await queryRunner.release();
  }
}

async function revertMigration(): Promise<void> {
  const migration = new AddRolesRoleEnumUniqueIndex1780590000000();
  const queryRunner: QueryRunner = ds.createQueryRunner();
  try {
    await migration.down(queryRunner);
  } finally {
    await queryRunner.release();
  }
}

/** Wipe every row so each test starts from a known pre-migration table. */
async function truncateAll(): Promise<void> {
  await ds.query(`TRUNCATE public.role_memberships, public.role_permissions, public.permissions, public.roles RESTART IDENTITY CASCADE`);
}

beforeAll(async () => {
  container = await new GenericContainer('postgres:18-alpine')
    .withExposedPorts(5432)
    .withEnvironment({ POSTGRES_DB: 'kf_test', POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: 'password' })
    // An open port is not a ready database. The message comes twice: once from the
    // image's init server, once from the real one.
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2).withStartupTimeout(60_000))
    .start();

  ds = new DataSource({
    type: 'postgres',
    host: container.getHost(),
    port: container.getMappedPort(5432),
    username: 'postgres',
    password: 'password',
    database: 'kf_test',
    entities: [],
    logging: false,
  });
  await ds.initialize();
  await ds.query(CREATE_SCHEMA_SQL);
}, 180_000);

afterAll(async () => {
  if (ds?.isInitialized) await ds.destroy();
  await container?.stop();
});

afterEach(async () => {
  await revertMigration();
  await truncateAll();
});

describe('AddRolesRoleEnumUniqueIndex1780590000000', () => {
  it('the fixture starts PRE-migration — duplicate ADMIN rows insert cleanly before up() runs', async () => {
    await ds.query(`INSERT INTO public.roles ("name", "roleENUM") VALUES ('Admin', 'ADMIN'), ('Admin (dupe)', 'ADMIN')`);
    const rows = await ds.query<Array<{ count: string }>>(`SELECT count(*)::text AS count FROM public.roles WHERE "roleENUM" = 'ADMIN'`);
    expect(rows[0].count).toBe('2');
  });

  it('installs the unique index — a second ADMIN row is rejected after up()', async () => {
    await ds.query(`INSERT INTO public.roles ("name", "roleENUM") VALUES ('Admin', 'ADMIN')`);
    await runMigration();

    await expect(ds.query(`INSERT INTO public.roles ("name", "roleENUM") VALUES ('Admin (dupe)', 'ADMIN')`)).rejects.toThrow(/duplicate key value violates unique constraint/);
  });

  it('leaves custom roles alone — many roleENUM NULL rows stay legal (NULLs are distinct)', async () => {
    await runMigration();
    await ds.query(`INSERT INTO public.roles ("name", "roleENUM") VALUES ('Custom A', NULL), ('Custom B', NULL), ('Custom C', NULL)`);
    const rows = await ds.query<Array<{ count: string }>>(`SELECT count(*)::text AS count FROM public.roles WHERE "roleENUM" IS NULL`);
    expect(rows[0].count).toBe('3');
  });

  it('makes ON CONFLICT ("roleENUM") inferable — the shape rbacSeed.seedRoles() upserts with', async () => {
    await runMigration();
    await ds.query(`INSERT INTO public.roles ("name", "roleENUM") VALUES ('Owner', 'OWNER')`);
    await ds.query(`
      INSERT INTO public.roles ("name", "description", "roleENUM") VALUES ('Owner', 'Owns the organization; can delete it.', 'OWNER')
      ON CONFLICT ("roleENUM") DO UPDATE SET "name" = EXCLUDED."name", "description" = EXCLUDED."description", "deletedDate" = NULL
    `);
    const rows = await ds.query<Array<{ count: string; description: string }>>(`SELECT count(*)::text AS count, max("description") AS description FROM public.roles WHERE "roleENUM" = 'OWNER'`);
    expect(rows[0].count).toBe('1');
    expect(rows[0].description).toBe('Owns the organization; can delete it.');
  });

  describe('dedup step', () => {
    it('keeps the live row and drops the soft-deleted duplicate (deletedDate IS NULL wins)', async () => {
      const softDeletedId = randomUUID();
      const liveId = randomUUID();
      // The soft-deleted row is deliberately the OLDER one, so a naive
      // "keep the oldest" rule would keep the wrong row.
      await ds.query(`INSERT INTO public.roles ("roleId", "name", "roleENUM", "deletedDate", "createdDate") VALUES ($1, 'Viewer (deleted)', 'VIEWER', now(), now() - interval '2 days')`, [softDeletedId]);
      await ds.query(`INSERT INTO public.roles ("roleId", "name", "roleENUM", "createdDate") VALUES ($1, 'Viewer', 'VIEWER', now() - interval '1 day')`, [liveId]);

      await runMigration();

      const rows = await ds.query<Array<{ roleId: string }>>(`SELECT "roleId" FROM public.roles WHERE "roleENUM" = 'VIEWER'`);
      expect(rows).toHaveLength(1);
      expect(rows[0].roleId).toBe(liveId);
    });

    it('breaks a live/live tie on the oldest createdDate', async () => {
      const olderId = randomUUID();
      const newerId = randomUUID();
      await ds.query(`INSERT INTO public.roles ("roleId", "name", "roleENUM", "createdDate") VALUES ($1, 'Member', 'MEMBER', now() - interval '3 days')`, [olderId]);
      await ds.query(`INSERT INTO public.roles ("roleId", "name", "roleENUM", "createdDate") VALUES ($1, 'Member (dupe)', 'MEMBER', now())`, [newerId]);

      await runMigration();

      const rows = await ds.query<Array<{ roleId: string }>>(`SELECT "roleId" FROM public.roles WHERE "roleENUM" = 'MEMBER'`);
      expect(rows).toHaveLength(1);
      expect(rows[0].roleId).toBe(olderId);
    });

    it('repoints role_permissions off the loser onto the keeper, merging duplicate grants', async () => {
      const keeperId = randomUUID();
      const loserId = randomUUID();
      const sharedPermId = randomUUID();
      const loserOnlyPermId = randomUUID();
      await ds.query(`INSERT INTO public.roles ("roleId", "name", "roleENUM", "createdDate") VALUES ($1, 'Admin', 'ADMIN', now() - interval '2 days'), ($2, 'Admin (dupe)', 'ADMIN', now())`, [keeperId, loserId]);
      await ds.query(`INSERT INTO public.permissions ("permissionId", "name", "permissionENUM") VALUES ($1, 'Shared', 'FLOW_READ'), ($2, 'Loser only', 'FLOW_EDIT')`, [sharedPermId, loserOnlyPermId]);
      // Both roles hold the shared permission (a straight repoint would violate
      // UQ_role_permissions_role_permission); only the loser holds the other.
      await ds.query(`INSERT INTO public.role_permissions ("roleId", "permissionId") VALUES ($1, $2), ($3, $2), ($3, $4)`, [keeperId, sharedPermId, loserId, loserOnlyPermId]);

      await runMigration();

      const grants = await ds.query<Array<{ roleId: string; permissionId: string }>>(`SELECT "roleId", "permissionId" FROM public.role_permissions ORDER BY "permissionId"`);
      expect(grants).toHaveLength(2);
      for (const g of grants) expect(g.roleId).toBe(keeperId);
      expect(grants.map((g) => g.permissionId).sort()).toEqual([sharedPermId, loserOnlyPermId].sort());
    });

    it('repoints role_memberships off the loser onto the keeper, dropping would-be duplicates (org-scoped AND platform-scoped)', async () => {
      const keeperId = randomUUID();
      const loserId = randomUUID();
      const userBoth = randomUUID();
      const userLoserOnly = randomUUID();
      const orgId = randomUUID();
      await ds.query(`INSERT INTO public.roles ("roleId", "name", "roleENUM", "createdDate") VALUES ($1, 'Platform Admin', 'PLATFORM_ADMIN', now() - interval '2 days'), ($2, 'Platform Admin (dupe)', 'PLATFORM_ADMIN', now())`, [keeperId, loserId]);
      await ds.query(
        `INSERT INTO public.role_memberships ("roleId", "userId", "organizationId") VALUES
           ($1, $3, $5),   -- keeper, org-scoped   (collides with the loser row below)
           ($2, $3, $5),   -- loser,  org-scoped   -> dropped
           ($1, $3, NULL), -- keeper, platform     (collides with the loser row below)
           ($2, $3, NULL), -- loser,  platform     -> dropped
           ($2, $4, $5)    -- loser,  org-scoped, distinct user -> repointed`,
        [keeperId, loserId, userBoth, userLoserOnly, orgId],
      );

      await runMigration();

      const memberships = await ds.query<Array<{ roleId: string; userId: string; organizationId: string | null }>>(`SELECT "roleId", "userId", "organizationId" FROM public.role_memberships`);
      expect(memberships).toHaveLength(3);
      for (const m of memberships) expect(m.roleId).toBe(keeperId);
      expect(memberships.filter((m) => m.userId === userBoth)).toHaveLength(2);
      expect(memberships.filter((m) => m.userId === userLoserOnly)).toHaveLength(1);
    });

    it('collapses a three-way duplicate down to a single row', async () => {
      await ds.query(`INSERT INTO public.roles ("name", "roleENUM", "createdDate") VALUES ('Operator', 'OPERATOR', now() - interval '3 days'), ('Operator', 'OPERATOR', now() - interval '2 days'), ('Operator', 'OPERATOR', now())`);

      await runMigration();

      const rows = await ds.query<Array<{ count: string }>>(`SELECT count(*)::text AS count FROM public.roles WHERE "roleENUM" = 'OPERATOR'`);
      expect(rows[0].count).toBe('1');
    });

    it('is a no-op on a healthy table — every distinct built-in role survives', async () => {
      await ds.query(
        `INSERT INTO public.roles ("name", "roleENUM") VALUES ('Viewer','VIEWER'),('Member','MEMBER'),('Operator','OPERATOR'),('Admin','ADMIN'),('Owner','OWNER'),('Platform Admin','PLATFORM_ADMIN'),('Super Admin','SUPER_ADMIN'),('Custom', NULL)`,
      );

      await runMigration();

      const rows = await ds.query<Array<{ count: string }>>(`SELECT count(*)::text AS count FROM public.roles`);
      expect(rows[0].count).toBe('8');
    });
  });

  it('down() drops the index and lets duplicates back in (dedup itself is forward-only)', async () => {
    await ds.query(`INSERT INTO public.roles ("name", "roleENUM") VALUES ('Admin', 'ADMIN')`);
    await runMigration();
    await revertMigration();

    await ds.query(`INSERT INTO public.roles ("name", "roleENUM") VALUES ('Admin (dupe)', 'ADMIN')`);
    const rows = await ds.query<Array<{ count: string }>>(`SELECT count(*)::text AS count FROM public.roles WHERE "roleENUM" = 'ADMIN'`);
    expect(rows[0].count).toBe('2');
  });

  it('up() is re-runnable — a second run on an already-migrated table does not throw', async () => {
    await ds.query(`INSERT INTO public.roles ("name", "roleENUM") VALUES ('Admin', 'ADMIN')`);
    await runMigration();
    await expect(runMigration()).resolves.toBeUndefined();
  });
});
