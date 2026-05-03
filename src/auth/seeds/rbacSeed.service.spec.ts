import {
  Permission,
  Role,
  RolePermission,
} from '@integrationbuilder/shared-dto';
import { PermissionENUM, RoleENUM } from '@integrationbuilder/shared-dto';
import { Repository } from 'typeorm';
import { RbacSeedService } from './rbacSeed.service';

function buildRepoMock<T extends object>(
  initialRows: T[] = [],
): Repository<T> & { rows: T[] } {
  const rows = [...initialRows];
  return {
    rows,
    findOne: jest.fn(async (opts: { where: Partial<T> }) => {
      const matches = (
        row: Record<string, unknown>,
        where: Record<string, unknown>,
      ): boolean =>
        Object.entries(where).every(([k, v]) => {
          const rv = row[k];
          if (v !== null && typeof v === 'object') {
            // Nested relation filter, e.g. { role: { roleId: ... } }.
            return (
              rv !== null &&
              typeof rv === 'object' &&
              matches(
                rv as Record<string, unknown>,
                v as Record<string, unknown>,
              )
            );
          }
          return rv === v;
        });
      return (
        rows.find((r) =>
          matches(
            r as Record<string, unknown>,
            opts.where as Record<string, unknown>,
          ),
        ) ?? null
      );
    }),
    find: jest.fn(async () => [...rows]),
    create: jest.fn((dto: Partial<T>) => ({ ...dto }) as T),
    save: jest.fn(async (dto: T) => {
      // Assign a fake id if missing.
      const out = { ...dto } as Record<string, unknown>;
      if (
        !out.roleId &&
        (dto as Record<string, unknown>).roleENUM !== undefined
      )
        out.roleId = `role-${rows.length}`;
      if (
        !out.permissionId &&
        (dto as Record<string, unknown>).permissionENUM !== undefined
      )
        out.permissionId = `perm-${rows.length}`;
      if (
        !out.rolePermissionId &&
        (dto as Record<string, unknown>).role !== undefined
      )
        out.rolePermissionId = `rp-${rows.length}`;
      // Backfill scalar FKs the seeder reads.
      if ((out.role as Role | undefined)?.roleId)
        out.roleId = (out.role as Role).roleId;
      if ((out.permission as Permission | undefined)?.permissionId)
        out.permissionId = (out.permission as Permission).permissionId;
      rows.push(out as T);
      return out as T;
    }),
  } as unknown as Repository<T> & { rows: T[] };
}

/** Helper: run the seeder and return the seeded RolePermission rows. */
async function seedAndGetGrants(): Promise<{
  rpRows: RolePermission[];
  roleRows: Role[];
}> {
  const roleRepo = buildRepoMock<Role>();
  const permRepo = buildRepoMock<Permission>();
  const rpRepo = buildRepoMock<RolePermission>();
  const sut = new RbacSeedService(roleRepo, permRepo, rpRepo);
  await sut.onApplicationBootstrap();
  return {
    rpRows: rpRepo.rows as unknown as RolePermission[],
    roleRows: roleRepo.rows as unknown as Role[],
  };
}

/** Returns true when the grant matrix includes perm for role. */
function hasGrant(
  rpRows: RolePermission[],
  roleEnum: RoleENUM,
  permEnum: PermissionENUM,
): boolean {
  return rpRows.some(
    (rp) =>
      (rp.role as unknown as Role)?.roleENUM === roleEnum &&
      (rp.permission as unknown as Permission)?.permissionENUM === permEnum,
  );
}

describe('template + category grants', () => {
  it('grants TEMPLATE_CREATE_ORG to MEMBER, ADMIN, OWNER, PLATFORM_ADMIN', async () => {
    const { rpRows } = await seedAndGetGrants();
    for (const role of [
      RoleENUM.MEMBER,
      RoleENUM.ADMIN,
      RoleENUM.OWNER,
      RoleENUM.PLATFORM_ADMIN,
    ]) {
      expect(hasGrant(rpRows, role, PermissionENUM.TEMPLATE_CREATE_ORG)).toBe(
        true,
      );
    }
  });

  it('does NOT grant TEMPLATE_CREATE_ORG to VIEWER or OPERATOR', async () => {
    const { rpRows } = await seedAndGetGrants();
    for (const role of [RoleENUM.VIEWER, RoleENUM.OPERATOR]) {
      expect(hasGrant(rpRows, role, PermissionENUM.TEMPLATE_CREATE_ORG)).toBe(
        false,
      );
    }
  });

  it('grants TEMPLATE_CREATE_PLATFORM only to PLATFORM_ADMIN (and SUPER_ADMIN via wildcard)', async () => {
    const { rpRows } = await seedAndGetGrants();
    expect(
      hasGrant(rpRows, RoleENUM.PLATFORM_ADMIN, PermissionENUM.TEMPLATE_CREATE_PLATFORM),
    ).toBe(true);
    expect(
      hasGrant(rpRows, RoleENUM.SUPER_ADMIN, PermissionENUM.TEMPLATE_CREATE_PLATFORM),
    ).toBe(true);
    for (const role of [
      RoleENUM.VIEWER,
      RoleENUM.MEMBER,
      RoleENUM.OPERATOR,
      RoleENUM.ADMIN,
      RoleENUM.OWNER,
    ]) {
      expect(
        hasGrant(rpRows, role, PermissionENUM.TEMPLATE_CREATE_PLATFORM),
      ).toBe(false);
    }
  });

  it('grants CATEGORY_MANAGE only to PLATFORM_ADMIN (and SUPER_ADMIN via wildcard)', async () => {
    const { rpRows } = await seedAndGetGrants();
    expect(
      hasGrant(rpRows, RoleENUM.PLATFORM_ADMIN, PermissionENUM.CATEGORY_MANAGE),
    ).toBe(true);
    expect(
      hasGrant(rpRows, RoleENUM.SUPER_ADMIN, PermissionENUM.CATEGORY_MANAGE),
    ).toBe(true);
    for (const role of [
      RoleENUM.VIEWER,
      RoleENUM.MEMBER,
      RoleENUM.OPERATOR,
      RoleENUM.ADMIN,
      RoleENUM.OWNER,
    ]) {
      expect(hasGrant(rpRows, role, PermissionENUM.CATEGORY_MANAGE)).toBe(
        false,
      );
    }
  });

  it('grants TEMPLATE_EDIT and TEMPLATE_DELETE to MEMBER, ADMIN, OWNER, PLATFORM_ADMIN', async () => {
    const { rpRows } = await seedAndGetGrants();
    for (const role of [
      RoleENUM.MEMBER,
      RoleENUM.ADMIN,
      RoleENUM.OWNER,
      RoleENUM.PLATFORM_ADMIN,
    ]) {
      expect(hasGrant(rpRows, role, PermissionENUM.TEMPLATE_EDIT)).toBe(true);
      expect(hasGrant(rpRows, role, PermissionENUM.TEMPLATE_DELETE)).toBe(true);
    }
  });
});

describe('RbacSeedService', () => {
  it('seeds the expected permission, role, and grant counts', async () => {
    const roleRepo = buildRepoMock<Role>();
    const permRepo = buildRepoMock<Permission>();
    const rpRepo = buildRepoMock<RolePermission>();
    const sut = new RbacSeedService(roleRepo, permRepo, rpRepo);

    await sut.onApplicationBootstrap();

    expect(permRepo.rows.length).toBe(Object.keys(PermissionENUM).length);
    expect(roleRepo.rows.length).toBe(Object.keys(RoleENUM).length);
    expect(rpRepo.rows.length).toBeGreaterThan(0);
  });

  it('is idempotent — second run does not insert duplicates', async () => {
    const roleRepo = buildRepoMock<Role>();
    const permRepo = buildRepoMock<Permission>();
    const rpRepo = buildRepoMock<RolePermission>();
    const sut = new RbacSeedService(roleRepo, permRepo, rpRepo);

    await sut.onApplicationBootstrap();
    const permsAfterFirst = permRepo.rows.length;
    const rolesAfterFirst = roleRepo.rows.length;
    const rpsAfterFirst = rpRepo.rows.length;

    await sut.onApplicationBootstrap();
    expect(permRepo.rows.length).toBe(permsAfterFirst);
    expect(roleRepo.rows.length).toBe(rolesAfterFirst);
    expect(rpRepo.rows.length).toBe(rpsAfterFirst);
  });
});
