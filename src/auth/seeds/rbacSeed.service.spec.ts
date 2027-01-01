import { Permission, Role, RoleMembership, RolePermission, User } from '@kineticflux/shared-dto';
import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { EntityManager, Repository } from 'typeorm';
import { RbacSeedService, TOKEN_VERSION_BUMP_CHUNK_SIZE } from './rbacSeed.service.js';
import { PLATFORM_EXCLUDED_PERMISSIONS } from '../services/platformExcludedPermissions.js';
import { CROSS_ORG_MARKER_RX } from '../../assist/guards/missing-org-filter.guard.js';

// ─── What this file is, and is NOT, the arbiter of ───────────────────────────
// This suite exists to pin the GRANT MATRIX — a pure data property of
// rbacSeed.service.ts that needs no database to be true. The fakes below are the
// thinnest table that lets the seeder run: rows, a unique key, and an upsert
// that overwrites on conflict.
//
// They are NOT the arbiter of what `INSERT … ON CONFLICT` means. Conflict-target
// inference, which columns the DO UPDATE set actually touches, whether a
// soft-deleted row still occupies its unique index, and what two boots racing on
// the same statement do are all decided by Postgres — and are proven against a
// real one in rbacSeed.service.int-spec.ts. If you find yourself teaching the
// fake a new SQL subtlety to make a test pass, that test belongs in the int-spec.

interface FakeRow {
  [column: string]: unknown;
  standardFields: { deletedDate: Date | null };
}

interface FakeTable<T extends object> {
  repo: Repository<T>;
  rows: FakeRow[];
}

/**
 * An in-memory table exposing the slice of Repository the seeder uses: find
 * (with `where` + `withDeleted`), upsert (insert-or-overwrite on whatever the
 * caller passes as `conflictPaths`) and softDelete (by id).
 */
function buildTable<T extends object>(idColumn: string, idPrefix: string): FakeTable<T> {
  const rows: FakeRow[] = [];

  // The seeder writes `standardFields.deletedDate` as a raw-SQL thunk
  // (`() => 'NULL'`); flatten it back to the value Postgres would store.
  const normalize = (value: Record<string, unknown>): { columns: Record<string, unknown>; deletedDate: Date | null } => {
    const { standardFields, ...columns } = value as { standardFields?: { deletedDate?: unknown } } & Record<string, unknown>;
    const raw = standardFields?.deletedDate;
    const deletedDate = typeof raw === 'function' ? null : ((raw as Date | null | undefined) ?? null);
    return { columns, deletedDate };
  };

  const repo = {
    find: jest.fn((opts?: { where?: Record<string, unknown>; withDeleted?: boolean }) => {
      const where = opts?.where ?? {};
      const matched = rows.filter((row) => Object.entries(where).every(([k, v]) => row[k] === v)).filter((row) => opts?.withDeleted === true || row.standardFields.deletedDate === null);
      // Clone so a caller mutating a result cannot reach back into the table.
      return Promise.resolve(matched.map((row) => ({ ...row, standardFields: { ...row.standardFields } })));
    }),
    upsert: jest.fn((values: Record<string, unknown> | Record<string, unknown>[], opts: { conflictPaths: string[] }) => {
      for (const value of Array.isArray(values) ? values : [values]) {
        const { columns, deletedDate } = normalize(value);
        const existing = rows.find((row) => opts.conflictPaths.every((col) => row[col] === columns[col]));
        if (existing) {
          Object.assign(existing, columns);
          existing.standardFields.deletedDate = deletedDate;
        } else {
          rows.push({ [idColumn]: `${idPrefix}-${rows.length}`, ...columns, standardFields: { deletedDate } });
        }
      }
      return Promise.resolve({ identifiers: [], generatedMaps: [], raw: [] });
    }),
    softDelete: jest.fn((ids: string[]) => {
      for (const row of rows) {
        if (ids.includes(row[idColumn] as string)) row.standardFields.deletedDate = new Date();
      }
      return Promise.resolve({ affected: ids.length, raw: [], generatedMaps: [] });
    }),
  } as unknown as Repository<T>;

  return { repo, rows };
}

interface RbacFakes {
  roles: FakeTable<Role>;
  permissions: FakeTable<Permission>;
  grants: FakeTable<RolePermission>;
  membershipRepo: Repository<RoleMembership>;
  /** The membership lookup, exposed directly so assertions never unbind it. */
  membershipFind: jest.Mock;
  userRepo: Repository<User>;
  increment: jest.Mock;
  /** The revoke-phase transaction runner, exposed so tests can assert on it. */
  transaction: jest.Mock;
  sut: RbacSeedService;
}

function buildRbacFakes(): RbacFakes {
  const roles = buildTable<Role>('roleId', 'role');
  const permissions = buildTable<Permission>('permissionId', 'perm');
  const grants = buildTable<RolePermission>('rolePermissionId', 'rp');
  const membershipFind = jest.fn((): Promise<RoleMembership[]> => Promise.resolve([]));
  const membershipRepo = { find: membershipFind } as unknown as Repository<RoleMembership>;
  const increment = jest.fn(() => Promise.resolve({ affected: 0, raw: [], generatedMaps: [] }));
  const userRepo = { increment } as unknown as Repository<User>;

  // The revoke phase runs inside `rolePermissionRepo.manager.transaction`, using
  // the transaction's `manager` to reach RolePermission/RoleMembership/User. The
  // fake manager routes each entity back to the in-memory fake above; the fake
  // `transaction` just runs the callback and returns its promise. Real
  // commit/rollback semantics are NOT modelled here — they are proven against a
  // real Postgres in rbacSeed.service.int-spec.ts (the mocked-arbiter rule).
  const repoByEntity = new Map<unknown, unknown>([
    [RolePermission, grants.repo],
    [RoleMembership, membershipRepo],
    [User, userRepo],
  ]);
  const manager = { getRepository: (entity: unknown) => repoByEntity.get(entity) } as unknown as EntityManager;
  const transaction = jest.fn(<T>(cb: (m: EntityManager) => Promise<T>): Promise<T> => cb(manager));
  (grants.repo as unknown as { manager: { transaction: jest.Mock } }).manager = { transaction };

  const sut = new RbacSeedService(roles.repo, permissions.repo, grants.repo);
  return { roles, permissions, grants, membershipRepo, membershipFind, userRepo, increment, transaction, sut };
}

/** One seeded grant, resolved back to the enums the matrix is written in. */
interface ResolvedGrant {
  roleENUM: RoleENUM | null;
  permissionENUM: PermissionENUM | null;
  revoked: boolean;
}

function resolveGrants(fakes: RbacFakes): ResolvedGrant[] {
  const roleById = new Map(fakes.roles.rows.map((r) => [r.roleId as string, r.roleENUM as RoleENUM]));
  const permById = new Map(fakes.permissions.rows.map((p) => [p.permissionId as string, p.permissionENUM as PermissionENUM]));
  return fakes.grants.rows.map((rp) => ({
    roleENUM: roleById.get(rp.roleId as string) ?? null,
    permissionENUM: permById.get(rp.permissionId as string) ?? null,
    revoked: rp.standardFields.deletedDate !== null,
  }));
}

/** Helper: run the seeder and return the seeded grants, resolved to enums. */
async function seedAndGetGrants(): Promise<{
  rpRows: ResolvedGrant[];
  roleRows: FakeRow[];
}> {
  const fakes = buildRbacFakes();
  await fakes.sut.onApplicationBootstrap();
  return { rpRows: resolveGrants(fakes), roleRows: fakes.roles.rows };
}

/** Returns true when the seeder left an effective (non-revoked) grant in place. */
function hasGrant(rpRows: ResolvedGrant[], roleEnum: RoleENUM, permEnum: PermissionENUM): boolean {
  return rpRows.some((rp) => rp.roleENUM === roleEnum && rp.permissionENUM === permEnum && !rp.revoked);
}

describe('who may run flows', () => {
  it.each([
    [RoleENUM.OWNER, true],
    [RoleENUM.ADMIN, true],
    [RoleENUM.MEMBER, true],
    [RoleENUM.OPERATOR, true],
    [RoleENUM.VIEWER, false],
  ])('%s: %s', async (role, allowed) => {
    const { rpRows } = await seedAndGetGrants();
    expect(hasGrant(rpRows, role, PermissionENUM.FLOW_EXECUTE)).toBe(allowed);
  });
});

// v1 simplification: only PLATFORM_ADMIN holds the 5 template/category write permissions.
// TEMPLATE_CREATE_ORG and the (own) helper in canEditTemplate exist as forward-compat for
// a v2 model that opens template authorship to org users. No org-scoped role (MEMBER /
// ADMIN / OWNER) holds any template write permission in v1.
// ─── Vault permission grants (spec §11.4) ────────────────────────────────────
// CRITICAL security requirement: MANAGE_ORG_VAULT MUST NOT be granted to
// PLATFORM_ADMIN or SUPER_ADMIN. Platform-level roles must never hold
// org-scoped cryptographic authority.
describe('vault permission grants', () => {
  it('grants MANAGE_ORG_VAULT and VIEW_ORG_VAULT_STATUS to OWNER', async () => {
    const { rpRows } = await seedAndGetGrants();
    expect(hasGrant(rpRows, RoleENUM.OWNER, PermissionENUM.MANAGE_ORG_VAULT)).toBe(true);
    expect(hasGrant(rpRows, RoleENUM.OWNER, PermissionENUM.VIEW_ORG_VAULT_STATUS)).toBe(true);
  });

  it('grants MANAGE_ORG_VAULT and VIEW_ORG_VAULT_STATUS to ADMIN', async () => {
    const { rpRows } = await seedAndGetGrants();
    expect(hasGrant(rpRows, RoleENUM.ADMIN, PermissionENUM.MANAGE_ORG_VAULT)).toBe(true);
    expect(hasGrant(rpRows, RoleENUM.ADMIN, PermissionENUM.VIEW_ORG_VAULT_STATUS)).toBe(true);
  });

  it('grants VIEW_ORG_VAULT_STATUS but NOT MANAGE_ORG_VAULT to MEMBER', async () => {
    const { rpRows } = await seedAndGetGrants();
    expect(hasGrant(rpRows, RoleENUM.MEMBER, PermissionENUM.VIEW_ORG_VAULT_STATUS)).toBe(true);
    expect(hasGrant(rpRows, RoleENUM.MEMBER, PermissionENUM.MANAGE_ORG_VAULT)).toBe(false);
  });

  it('grants NEITHER vault permission to VIEWER', async () => {
    const { rpRows } = await seedAndGetGrants();
    expect(hasGrant(rpRows, RoleENUM.VIEWER, PermissionENUM.MANAGE_ORG_VAULT)).toBe(false);
    expect(hasGrant(rpRows, RoleENUM.VIEWER, PermissionENUM.VIEW_ORG_VAULT_STATUS)).toBe(false);
  });

  it('grants NEITHER vault permission to OPERATOR', async () => {
    const { rpRows } = await seedAndGetGrants();
    expect(hasGrant(rpRows, RoleENUM.OPERATOR, PermissionENUM.MANAGE_ORG_VAULT)).toBe(false);
    expect(hasGrant(rpRows, RoleENUM.OPERATOR, PermissionENUM.VIEW_ORG_VAULT_STATUS)).toBe(false);
  });

  it('does NOT grant MANAGE_ORG_VAULT to PLATFORM_ADMIN', async () => {
    const { rpRows } = await seedAndGetGrants();
    expect(hasGrant(rpRows, RoleENUM.PLATFORM_ADMIN, PermissionENUM.MANAGE_ORG_VAULT)).toBe(false);
  });

  // SUPER_ADMIN exclusion gate — asserts the Object.values(PermissionENUM) shortcut
  // has been replaced with the filtered list. If this test fails, platform-level roles
  // would hold org-scoped cryptographic authority, which is a critical security violation.
  it('does NOT grant MANAGE_ORG_VAULT or VIEW_ORG_VAULT_STATUS to SUPER_ADMIN', async () => {
    const { rpRows } = await seedAndGetGrants();
    expect(hasGrant(rpRows, RoleENUM.SUPER_ADMIN, PermissionENUM.MANAGE_ORG_VAULT)).toBe(false);
    expect(hasGrant(rpRows, RoleENUM.SUPER_ADMIN, PermissionENUM.VIEW_ORG_VAULT_STATUS)).toBe(false);
  });
});

// Same-shape pin as permission-evaluator.spec.ts's FU-3 test (svc d9458f3a), applied to the
// SEED side. GRANT_MATRIX[SUPER_ADMIN] in rbacSeed.service.ts currently computes its grant
// list directly from PLATFORM_EXCLUDED_PERMISSIONS
// (`Object.values(PermissionENUM).filter((p) => !PLATFORM_EXCLUDED_PERMISSIONS.has(p))`), but
// nothing pinned that relationship on the seed side — re-inlining a literal array here (e.g.
// dropping/adding a vault permission) would silently reopen the ST-RBAC-5 super-admin
// vault-isolation bypass at the seed layer with every existing test still green.
// Asserts SET-EQUALITY behaviorally over the whole PermissionENUM domain: the seeded
// SUPER_ADMIN role_permission row for a permission exists iff that permission is NOT in
// PLATFORM_EXCLUDED_PERMISSIONS. Covers both drift directions (under- and over-exclusion).
describe('SUPER_ADMIN grant table stays in sync with PLATFORM_EXCLUDED_PERMISSIONS (seed-side pin)', () => {
  it.each(Object.values(PermissionENUM))('SUPER_ADMIN grant for %s matches PLATFORM_EXCLUDED_PERMISSIONS membership', async (perm) => {
    const { rpRows } = await seedAndGetGrants();
    expect(hasGrant(rpRows, RoleENUM.SUPER_ADMIN, perm)).toBe(!PLATFORM_EXCLUDED_PERMISSIONS.has(perm));
  });
});

describe('template + category grants', () => {
  it('grants TEMPLATE_CREATE_ORG only to PLATFORM_ADMIN (not MEMBER/ADMIN/OWNER) in v1', async () => {
    const { rpRows } = await seedAndGetGrants();
    expect(hasGrant(rpRows, RoleENUM.PLATFORM_ADMIN, PermissionENUM.TEMPLATE_CREATE_ORG)).toBe(true);
    for (const role of [RoleENUM.MEMBER, RoleENUM.ADMIN, RoleENUM.OWNER]) {
      expect(hasGrant(rpRows, role, PermissionENUM.TEMPLATE_CREATE_ORG)).toBe(false);
    }
  });

  it('does NOT grant TEMPLATE_CREATE_ORG to VIEWER or OPERATOR', async () => {
    const { rpRows } = await seedAndGetGrants();
    for (const role of [RoleENUM.VIEWER, RoleENUM.OPERATOR]) {
      expect(hasGrant(rpRows, role, PermissionENUM.TEMPLATE_CREATE_ORG)).toBe(false);
    }
  });

  it('grants TEMPLATE_CREATE_PLATFORM only to PLATFORM_ADMIN (and SUPER_ADMIN via wildcard)', async () => {
    const { rpRows } = await seedAndGetGrants();
    expect(hasGrant(rpRows, RoleENUM.PLATFORM_ADMIN, PermissionENUM.TEMPLATE_CREATE_PLATFORM)).toBe(true);
    expect(hasGrant(rpRows, RoleENUM.SUPER_ADMIN, PermissionENUM.TEMPLATE_CREATE_PLATFORM)).toBe(true);
    for (const role of [RoleENUM.VIEWER, RoleENUM.MEMBER, RoleENUM.OPERATOR, RoleENUM.ADMIN, RoleENUM.OWNER]) {
      expect(hasGrant(rpRows, role, PermissionENUM.TEMPLATE_CREATE_PLATFORM)).toBe(false);
    }
  });

  it('grants CATEGORY_MANAGE only to PLATFORM_ADMIN (and SUPER_ADMIN via wildcard)', async () => {
    const { rpRows } = await seedAndGetGrants();
    expect(hasGrant(rpRows, RoleENUM.PLATFORM_ADMIN, PermissionENUM.CATEGORY_MANAGE)).toBe(true);
    expect(hasGrant(rpRows, RoleENUM.SUPER_ADMIN, PermissionENUM.CATEGORY_MANAGE)).toBe(true);
    for (const role of [RoleENUM.VIEWER, RoleENUM.MEMBER, RoleENUM.OPERATOR, RoleENUM.ADMIN, RoleENUM.OWNER]) {
      expect(hasGrant(rpRows, role, PermissionENUM.CATEGORY_MANAGE)).toBe(false);
    }
  });

  it('grants TEMPLATE_EDIT and TEMPLATE_DELETE only to PLATFORM_ADMIN (not MEMBER/ADMIN/OWNER) in v1', async () => {
    const { rpRows } = await seedAndGetGrants();
    // PLATFORM_ADMIN retains all 5 template/category write permissions
    expect(hasGrant(rpRows, RoleENUM.PLATFORM_ADMIN, PermissionENUM.TEMPLATE_EDIT)).toBe(true);
    expect(hasGrant(rpRows, RoleENUM.PLATFORM_ADMIN, PermissionENUM.TEMPLATE_DELETE)).toBe(true);
    // Org-scoped roles do NOT hold template write permissions in v1
    for (const role of [RoleENUM.MEMBER, RoleENUM.ADMIN, RoleENUM.OWNER]) {
      expect(hasGrant(rpRows, role, PermissionENUM.TEMPLATE_EDIT)).toBe(false);
      expect(hasGrant(rpRows, role, PermissionENUM.TEMPLATE_DELETE)).toBe(false);
    }
  });
});

// ─── Dependency-graph + budget grants ────────────────────────────────────────
// Both features intended these grants seeded onto org admins (knowledge-graph spec
// §RBAC: "seeded onto ORG_ADMIN … no automatic grant to FLOW_EDIT"; budget spec §5.4:
// "role_permissions rows for OWNER + ADMIN"). The intended migration never seeded
// rows, so RbacSeedService is the source of truth; these tests lock the contract.
describe('dependency-graph + budget grants', () => {
  it('grants ORG_DEPENDENCY_GRAPH_READ and ORG_DEPENDENCY_GRAPH_ADMIN to ADMIN and OWNER', async () => {
    const { rpRows } = await seedAndGetGrants();
    for (const role of [RoleENUM.ADMIN, RoleENUM.OWNER]) {
      expect(hasGrant(rpRows, role, PermissionENUM.ORG_DEPENDENCY_GRAPH_READ)).toBe(true);
      expect(hasGrant(rpRows, role, PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN)).toBe(true);
    }
  });

  it('does NOT grant dependency-graph permissions to MEMBER / OPERATOR / VIEWER (no FLOW_EDIT auto-grant)', async () => {
    const { rpRows } = await seedAndGetGrants();
    for (const role of [RoleENUM.MEMBER, RoleENUM.OPERATOR, RoleENUM.VIEWER]) {
      expect(hasGrant(rpRows, role, PermissionENUM.ORG_DEPENDENCY_GRAPH_READ)).toBe(false);
      expect(hasGrant(rpRows, role, PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN)).toBe(false);
    }
  });

  it('grants ORG_BUDGET_MANAGE to OWNER and ADMIN only (not MEMBER / OPERATOR / VIEWER)', async () => {
    const { rpRows } = await seedAndGetGrants();
    expect(hasGrant(rpRows, RoleENUM.OWNER, PermissionENUM.ORG_BUDGET_MANAGE)).toBe(true);
    expect(hasGrant(rpRows, RoleENUM.ADMIN, PermissionENUM.ORG_BUDGET_MANAGE)).toBe(true);
    for (const role of [RoleENUM.MEMBER, RoleENUM.OPERATOR, RoleENUM.VIEWER]) {
      expect(hasGrant(rpRows, role, PermissionENUM.ORG_BUDGET_MANAGE)).toBe(false);
    }
  });

  it('grants all 3 org-admin permissions to SUPER_ADMIN via the wildcard', async () => {
    const { rpRows } = await seedAndGetGrants();
    for (const p of [PermissionENUM.ORG_DEPENDENCY_GRAPH_READ, PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN, PermissionENUM.ORG_BUDGET_MANAGE]) {
      expect(hasGrant(rpRows, RoleENUM.SUPER_ADMIN, p)).toBe(true);
    }
  });
});

// ─── Flux Credit Core pricing grants — Task 17b ──────────────────────────────
// FLUX_PRICING_CONFIGURE/VIEW gate the token-svc credit-pricing proxy routes
// (peg authoring, tier-rate authoring/publish, margin readout, reconciliation).
// These are normal platform-admin config permissions (NOT vault/crypto-class),
// so they are NOT in PLATFORM_EXCLUDED_PERMISSIONS and DO flow to PLATFORM_ADMIN
// (and SUPER_ADMIN via the wildcard, same as the other platform-admin grants above).
describe('Flux Credit Core pricing grants (Task 17b)', () => {
  it('grants FLUX_PRICING_CONFIGURE and FLUX_PRICING_VIEW to PLATFORM_ADMIN', async () => {
    const { rpRows } = await seedAndGetGrants();
    expect(hasGrant(rpRows, RoleENUM.PLATFORM_ADMIN, PermissionENUM.FLUX_PRICING_CONFIGURE)).toBe(true);
    expect(hasGrant(rpRows, RoleENUM.PLATFORM_ADMIN, PermissionENUM.FLUX_PRICING_VIEW)).toBe(true);
  });

  it('grants FLUX_PRICING_CONFIGURE and FLUX_PRICING_VIEW to SUPER_ADMIN via the wildcard', async () => {
    const { rpRows } = await seedAndGetGrants();
    expect(hasGrant(rpRows, RoleENUM.SUPER_ADMIN, PermissionENUM.FLUX_PRICING_CONFIGURE)).toBe(true);
    expect(hasGrant(rpRows, RoleENUM.SUPER_ADMIN, PermissionENUM.FLUX_PRICING_VIEW)).toBe(true);
  });

  it('does NOT grant FLUX_PRICING_CONFIGURE or FLUX_PRICING_VIEW to org-scoped roles', async () => {
    const { rpRows } = await seedAndGetGrants();
    for (const role of [RoleENUM.VIEWER, RoleENUM.MEMBER, RoleENUM.OPERATOR, RoleENUM.ADMIN, RoleENUM.OWNER]) {
      expect(hasGrant(rpRows, role, PermissionENUM.FLUX_PRICING_CONFIGURE)).toBe(false);
      expect(hasGrant(rpRows, role, PermissionENUM.FLUX_PRICING_VIEW)).toBe(false);
    }
  });
});

// ─── Billing grants — Flux Credit Core Workstream C, Task 7 ─────────────────
// BILLING_MANAGE mirrors ORG_BUDGET_MANAGE's placement exactly: OWNER + ADMIN
// only, no auto-grant to MEMBER/OPERATOR/VIEWER, and no direct PLATFORM_ADMIN
// grant (the platform-admin billing routes are gated on PLATFORM_ADMIN
// itself, not this org-scoped permission). SUPER_ADMIN gets it via the
// Object.values(PermissionENUM) wildcard (not in PLATFORM_EXCLUDED_PERMISSIONS
// — this is a normal org-admin config permission, not vault/crypto-class).
describe('Billing grants (Task 7 — Flux Credit C)', () => {
  it('grants BILLING_MANAGE to OWNER and ADMIN only (mirrors ORG_BUDGET_MANAGE)', async () => {
    const { rpRows } = await seedAndGetGrants();
    expect(hasGrant(rpRows, RoleENUM.OWNER, PermissionENUM.BILLING_MANAGE)).toBe(true);
    expect(hasGrant(rpRows, RoleENUM.ADMIN, PermissionENUM.BILLING_MANAGE)).toBe(true);
    for (const role of [RoleENUM.MEMBER, RoleENUM.OPERATOR, RoleENUM.VIEWER, RoleENUM.PLATFORM_ADMIN]) {
      expect(hasGrant(rpRows, role, PermissionENUM.BILLING_MANAGE)).toBe(false);
    }
  });

  it('grants BILLING_MANAGE to SUPER_ADMIN via the wildcard', async () => {
    const { rpRows } = await seedAndGetGrants();
    expect(hasGrant(rpRows, RoleENUM.SUPER_ADMIN, PermissionENUM.BILLING_MANAGE)).toBe(true);
  });
});

// ─── MCP Server grants — Program D (virtual MCP servers), Task 3 ────────────
// MCP_SERVER_READ / MCP_SERVER_MANAGE mirror the AGENT_READ / AGENT_* placement
// exactly: OPERATOR gets read-only visibility (same as it does for AGENT_READ),
// ADMIN/OWNER/PLATFORM_ADMIN get full read+manage. SUPER_ADMIN picks up both via
// the Object.values(PermissionENUM) wildcard filter (neither permission is
// vault/crypto-class, so neither belongs in PLATFORM_EXCLUDED_PERMISSIONS).
describe('MCP Server grants (Program D, Task 3)', () => {
  it('grants MCP_SERVER_READ and MCP_SERVER_MANAGE to ADMIN, OWNER, and PLATFORM_ADMIN', async () => {
    const { rpRows } = await seedAndGetGrants();
    for (const role of [RoleENUM.ADMIN, RoleENUM.OWNER, RoleENUM.PLATFORM_ADMIN]) {
      expect(hasGrant(rpRows, role, PermissionENUM.MCP_SERVER_READ)).toBe(true);
      expect(hasGrant(rpRows, role, PermissionENUM.MCP_SERVER_MANAGE)).toBe(true);
    }
  });

  it('grants MCP_SERVER_READ but NOT MCP_SERVER_MANAGE to OPERATOR (mirrors AGENT_READ)', async () => {
    const { rpRows } = await seedAndGetGrants();
    expect(hasGrant(rpRows, RoleENUM.OPERATOR, PermissionENUM.MCP_SERVER_READ)).toBe(true);
    expect(hasGrant(rpRows, RoleENUM.OPERATOR, PermissionENUM.MCP_SERVER_MANAGE)).toBe(false);
  });

  it('does NOT grant either MCP Server permission to VIEWER or MEMBER', async () => {
    const { rpRows } = await seedAndGetGrants();
    for (const role of [RoleENUM.VIEWER, RoleENUM.MEMBER]) {
      expect(hasGrant(rpRows, role, PermissionENUM.MCP_SERVER_READ)).toBe(false);
      expect(hasGrant(rpRows, role, PermissionENUM.MCP_SERVER_MANAGE)).toBe(false);
    }
  });

  it('grants MCP_SERVER_READ and MCP_SERVER_MANAGE to SUPER_ADMIN via the wildcard', async () => {
    const { rpRows } = await seedAndGetGrants();
    expect(hasGrant(rpRows, RoleENUM.SUPER_ADMIN, PermissionENUM.MCP_SERVER_READ)).toBe(true);
    expect(hasGrant(rpRows, RoleENUM.SUPER_ADMIN, PermissionENUM.MCP_SERVER_MANAGE)).toBe(true);
  });
});

describe('RbacSeedService', () => {
  it('seeds the expected permission, role, and grant counts', async () => {
    const fakes = buildRbacFakes();

    await fakes.sut.onApplicationBootstrap();

    expect(fakes.permissions.rows.length).toBe(Object.keys(PermissionENUM).length);
    expect(fakes.roles.rows.length).toBe(Object.keys(RoleENUM).length);
    expect(fakes.grants.rows.length).toBeGreaterThan(0);
  });

  it('is idempotent — second run does not insert duplicates', async () => {
    const fakes = buildRbacFakes();

    await fakes.sut.onApplicationBootstrap();
    const permsAfterFirst = fakes.permissions.rows.length;
    const rolesAfterFirst = fakes.roles.rows.length;
    const rpsAfterFirst = fakes.grants.rows.length;

    await fakes.sut.onApplicationBootstrap();
    expect(fakes.permissions.rows.length).toBe(permsAfterFirst);
    expect(fakes.roles.rows.length).toBe(rolesAfterFirst);
    expect(fakes.grants.rows.length).toBe(rpsAfterFirst);
  });

  // HIGH-1 regression: duplicate grants must not accumulate across multiple seeds.
  // Before the upsert fix, calling seedGrants() twice (or seeding on a DB that
  // already has rows) would insert a second role_permission row for each grant,
  // causing softRemove of one row to leave the second duplicate effective.
  it('HIGH-1: uses upsert — no duplicate (roleId, permissionId) rows after repeated seeds', async () => {
    const fakes = buildRbacFakes();

    await fakes.sut.onApplicationBootstrap();
    await fakes.sut.onApplicationBootstrap();

    const seen = new Set<string>();
    for (const row of fakes.grants.rows) {
      const key = `${String(row['roleId'])}:${String(row['permissionId'])}`;
      expect(seen.has(key)).toBe(false); // duplicate would fail here
      seen.add(key);
    }
  });

  // 1-4: ASSIST_PLATFORM_CONFIGURE / ASSIST_ORG_CONFIGURE shipped with their own
  // enum name as their display name. `name` is the string the permissions UI
  // renders verbatim, so this asserts over every seeded row rather than just the
  // two that were wrong — the next definition added is covered too.
  it('every permission definition carries human copy, not a bare enum literal (1-4)', async () => {
    const enumNames = new Set<string>(Object.values(PermissionENUM));
    const fakes = buildRbacFakes();

    await fakes.sut.onApplicationBootstrap();

    const rawNamed = fakes.permissions.rows.filter((row) => enumNames.has(row.name as string)).map((row) => row.permissionENUM);
    expect(rawNamed).toEqual([]);
  });
});

// ─── svc-08-F3 warn-and-skip branch (1-6) ────────────────────────────────────
// A permission the matrix requires but PERMISSION_DEFS never seeded cannot be
// granted. The branch warns rather than failing the boot — but it also has to
// hold back the revoke pass for that role, because "not in the required set" no
// longer means "no longer granted" once the required set is itself incomplete.
describe('seedGrants — a required permission with no seeded Permission row', () => {
  /**
   * Hide `missing` from the permission LOOKUP seedGrants does, leaving the table
   * itself intact — the state a DB is in when PERMISSION_DEFS lost an entry the
   * matrix still references. seedPermissions upserts rather than reads, so only
   * the grant pass sees the gap.
   */
  function hidePermission(fakes: RbacFakes, missing: PermissionENUM): void {
    const rows = fakes.permissions.rows;
    (fakes.permissions.repo.find as unknown as jest.Mock).mockImplementation(() => Promise.resolve(rows.filter((p) => p.permissionENUM !== missing).map((r) => ({ ...r, standardFields: { ...r.standardFields } }))));
  }

  it('warns naming the permission and the role, and seeds every other grant', async () => {
    const fakes = buildRbacFakes();
    hidePermission(fakes, PermissionENUM.FLOW_READ);
    const warn = jest.spyOn(fakes.sut['logger'], 'warn').mockImplementation(() => undefined);
    jest.spyOn(fakes.sut['logger'], 'log').mockImplementation(() => undefined);

    await fakes.sut.onApplicationBootstrap();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('PermissionENUM.FLOW_READ'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(RoleENUM.VIEWER));
    const grants = resolveGrants(fakes);
    expect(hasGrant(grants, RoleENUM.VIEWER, PermissionENUM.FLOW_READ)).toBe(false);
    expect(hasGrant(grants, RoleENUM.VIEWER, PermissionENUM.ORGANIZATION_READ)).toBe(true);
  });

  it('holds back the revoke pass for the affected role rather than revoking on an incomplete picture', async () => {
    // Seed cleanly first so VIEWER holds its full matrix set...
    const fakes = buildRbacFakes();
    jest.spyOn(fakes.sut['logger'], 'log').mockImplementation(() => undefined);
    await fakes.sut.onApplicationBootstrap();
    const before = resolveGrants(fakes).filter((g) => g.roleENUM === RoleENUM.VIEWER && !g.revoked);
    expect(before.length).toBeGreaterThan(1);

    // ...then make one of its permissions unresolvable and boot again.
    hidePermission(fakes, PermissionENUM.FLOW_READ);
    const warn = jest.spyOn(fakes.sut['logger'], 'warn').mockImplementation(() => undefined);

    await fakes.sut.onApplicationBootstrap();

    // Nothing revoked: FLOW_READ is still effective even though this boot could
    // not resolve it, and the rest of VIEWER's grants are untouched.
    const after = resolveGrants(fakes).filter((g) => g.roleENUM === RoleENUM.VIEWER && !g.revoked);
    expect(after.length).toBe(before.length);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('skipping the revoke pass'));
    expect(fakes.increment).not.toHaveBeenCalled();
  });
});

// ─── Reconciliation, at the unit level (1-2) ─────────────────────────────────
// The DB-level semantics (ON CONFLICT, soft-deleted rows occupying the unique
// index, concurrent boots) live in rbacSeed.service.int-spec.ts. What is checked
// here is the DECISION: which rows the seeder chooses to revoke, and that a
// revoke is accompanied by a token invalidation.
describe('seedGrants — revoking a grant the matrix no longer contains', () => {
  it('soft-deletes the stale grant and bumps tokenVersion for the role members', async () => {
    const fakes = buildRbacFakes();
    jest.spyOn(fakes.sut['logger'], 'warn').mockImplementation(() => undefined);
    jest.spyOn(fakes.sut['logger'], 'log').mockImplementation(() => undefined);
    await fakes.sut.onApplicationBootstrap();

    const viewerId = fakes.roles.rows.find((r) => r.roleENUM === RoleENUM.VIEWER)?.roleId as string;
    const secretManageId = fakes.permissions.rows.find((p) => p.permissionENUM === PermissionENUM.SECRET_MANAGE)?.permissionId as string;
    await fakes.grants.repo.upsert({ roleId: viewerId, permissionId: secretManageId }, { conflictPaths: ['roleId', 'permissionId'] });
    fakes.membershipFind.mockResolvedValue([{ userId: 'user-1' }, { userId: 'user-1' }, { userId: 'user-2' }] as RoleMembership[]);

    await fakes.sut.onApplicationBootstrap();

    expect(hasGrant(resolveGrants(fakes), RoleENUM.VIEWER, PermissionENUM.SECRET_MANAGE)).toBe(false);
    expect(fakes.increment).toHaveBeenCalledTimes(1);
    const [criteria, column, by] = fakes.increment.mock.calls[0] as [{ userId: { value: string[] } }, string, number];
    expect(column).toBe('tokenVersion');
    expect(by).toBe(1);
    // De-duplicated: a user holding the role in two orgs is bumped once.
    expect(criteria.userId.value).toEqual(['user-1', 'user-2']);
  });

  // M-F3: one `IN (…)` UPDATE binds a parameter per user, and the deduped
  // cross-org fan-out of a populous built-in role can approach Postgres's ~65k
  // bind-param ceiling. The bump is issued in chunks of TOKEN_VERSION_BUMP_CHUNK_SIZE.
  it('chunks the tokenVersion bump so a large member fan-out never exceeds the bind-param cap (M-F3)', async () => {
    const fakes = buildRbacFakes();
    jest.spyOn(fakes.sut['logger'], 'warn').mockImplementation(() => undefined);
    jest.spyOn(fakes.sut['logger'], 'log').mockImplementation(() => undefined);
    await fakes.sut.onApplicationBootstrap();

    const viewerId = fakes.roles.rows.find((r) => r.roleENUM === RoleENUM.VIEWER)?.roleId as string;
    const secretManageId = fakes.permissions.rows.find((p) => p.permissionENUM === PermissionENUM.SECRET_MANAGE)?.permissionId as string;
    await fakes.grants.repo.upsert({ roleId: viewerId, permissionId: secretManageId }, { conflictPaths: ['roleId', 'permissionId'] });

    // One member past a single chunk → the bump MUST split into two batches, and
    // every distinct member must be covered exactly once across them.
    const memberCount = TOKEN_VERSION_BUMP_CHUNK_SIZE + 1;
    const userIds = Array.from({ length: memberCount }, (_, i) => `user-${i}`);
    fakes.membershipFind.mockResolvedValue(userIds.map((userId) => ({ userId })));

    await fakes.sut.onApplicationBootstrap();

    // Each call is `[{ userId: In(chunk) }, 'tokenVersion', 1]`; In(chunk).value
    // is the chunk's userId array. Cast once, mirroring the sibling test above.
    const calls = fakes.increment.mock.calls as Array<[{ userId: { value: string[] } }, string, number]>;
    // Called once per batch, not once for the whole list.
    expect(calls).toHaveLength(2);
    const batches = calls.map((c) => c[0].userId.value);
    expect(batches.map((b) => b.length)).toEqual([TOKEN_VERSION_BUMP_CHUNK_SIZE, 1]);
    // No user dropped or double-counted: the batches partition the member set.
    const covered = batches.flat();
    expect(new Set(covered).size).toBe(memberCount);
    expect([...covered].sort()).toEqual([...userIds].sort());
    // Every batch bumps tokenVersion by exactly 1.
    for (const [, column, by] of calls) {
      expect(column).toBe('tokenVersion');
      expect(by).toBe(1);
    }
  });

  it('does not touch tokens when the boot revoked nothing', async () => {
    const fakes = buildRbacFakes();
    jest.spyOn(fakes.sut['logger'], 'log').mockImplementation(() => undefined);

    await fakes.sut.onApplicationBootstrap();
    await fakes.sut.onApplicationBootstrap();

    expect(fakes.increment).not.toHaveBeenCalled();
    expect(fakes.membershipFind).not.toHaveBeenCalled();
  });

  it('reads role members with the @cross-org marker — the query spans every org by design', async () => {
    const fakes = buildRbacFakes();
    jest.spyOn(fakes.sut['logger'], 'warn').mockImplementation(() => undefined);
    jest.spyOn(fakes.sut['logger'], 'log').mockImplementation(() => undefined);
    await fakes.sut.onApplicationBootstrap();

    const viewerId = fakes.roles.rows.find((r) => r.roleENUM === RoleENUM.VIEWER)?.roleId as string;
    const secretManageId = fakes.permissions.rows.find((p) => p.permissionENUM === PermissionENUM.SECRET_MANAGE)?.permissionId as string;
    await fakes.grants.repo.upsert({ roleId: viewerId, permissionId: secretManageId }, { conflictPaths: ['roleId', 'permissionId'] });

    await fakes.sut.onApplicationBootstrap();

    // Pinned against the guard's OWN exported contract rather than a copied
    // string: a drifting literal fails silently, and the cost of that drift is a
    // query that throws in every non-prod environment.
    const [findOptions] = fakes.membershipFind.mock.calls[0] as [{ comment?: string }];
    expect(findOptions.comment).toBeDefined();
    expect(CROSS_ORG_MARKER_RX.test(findOptions.comment ?? '')).toBe(true);
  });
});
