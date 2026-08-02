import { Permission, Role, RolePermission } from '@kineticflux/shared-dto';
import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { RbacSeedService } from './rbacSeed.service.js';
import { PLATFORM_EXCLUDED_PERMISSIONS } from '../services/platformExcludedPermissions.js';

function buildRepoMock<T extends object>(initialRows: T[] = []): Repository<T> & { rows: T[] } {
  const rows = [...initialRows];

  const materializeRow = (dto: Partial<T>): Record<string, unknown> => {
    const out = { ...dto } as Record<string, unknown>;
    if (!out.roleId && (dto as Record<string, unknown>).roleENUM !== undefined) out.roleId = `role-${rows.length}`;
    if (!out.permissionId && (dto as Record<string, unknown>).permissionENUM !== undefined) out.permissionId = `perm-${rows.length}`;
    if (!out.rolePermissionId && (dto as Record<string, unknown>).role !== undefined) out.rolePermissionId = `rp-${rows.length}`;
    // Backfill scalar FKs the seeder reads.
    if ((out.role as Role | undefined)?.roleId) out.roleId = (out.role as Role).roleId;
    if ((out.permission as Permission | undefined)?.permissionId) out.permissionId = (out.permission as Permission).permissionId;
    return out;
  };

  return {
    rows,
    findOne: jest.fn((opts: { where: Partial<T> }) => {
      const matches = (row: Record<string, unknown>, where: Record<string, unknown>): boolean =>
        Object.entries(where).every(([k, v]) => {
          const rv = row[k];
          if (v !== null && typeof v === 'object') {
            // Nested relation filter, e.g. { role: { roleId: ... } }.
            return rv !== null && typeof rv === 'object' && matches(rv as Record<string, unknown>, v as Record<string, unknown>);
          }
          return rv === v;
        });
      return Promise.resolve(rows.find((r) => matches(r as Record<string, unknown>, opts.where as Record<string, unknown>)) ?? null);
    }),
    find: jest.fn(() => Promise.resolve([...rows])),
    create: jest.fn((dto: Partial<T>) => ({ ...dto }) as T),
    save: jest.fn((dto: T) => {
      const out = materializeRow(dto);
      rows.push(out as T);
      return Promise.resolve(out as T);
    }),
    // Simulate INSERT ... ON CONFLICT (conflictPaths) DO NOTHING
    upsert: jest.fn((dto: T, opts: { conflictPaths: string[] }) => {
      const out = materializeRow(dto);
      const isDuplicate = rows.some((existing) => {
        const r = existing as Record<string, unknown>;
        return opts.conflictPaths.every((col) => r[col] !== undefined && r[col] === out[col]);
      });
      if (!isDuplicate) {
        rows.push(out as T);
      }
      return Promise.resolve({ identifiers: [], generatedMaps: [], raw: [] });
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
    rpRows: rpRepo.rows,
    roleRows: roleRepo.rows,
  };
}

/** Returns true when the grant matrix includes perm for role. */
function hasGrant(rpRows: RolePermission[], roleEnum: RoleENUM, permEnum: PermissionENUM): boolean {
  return rpRows.some((rp) => rp.role?.roleENUM === roleEnum && rp.permission?.permissionENUM === permEnum);
}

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

  // HIGH-1 regression: duplicate grants must not accumulate across multiple seeds.
  // Before the upsert fix, calling seedGrants() twice (or seeding on a DB that
  // already has rows) would insert a second role_permission row for each grant,
  // causing softRemove of one row to leave the second duplicate effective.
  it('HIGH-1: uses upsert — no duplicate (roleId, permissionId) rows after repeated seeds', async () => {
    const roleRepo = buildRepoMock<Role>();
    const permRepo = buildRepoMock<Permission>();
    const rpRepo = buildRepoMock<RolePermission>();
    const sut = new RbacSeedService(roleRepo, permRepo, rpRepo);

    await sut.onApplicationBootstrap();
    await sut.onApplicationBootstrap();

    // All grant rows must be unique by (roleId, permissionId)
    const rows = rpRepo.rows as unknown as Array<Record<string, unknown>>;
    const seen = new Set<string>();
    for (const row of rows) {
      const key = `${String(row['roleId'])}:${String(row['permissionId'])}`;
      expect(seen.has(key)).toBe(false); // duplicate would fail here
      seen.add(key);
    }
  });
});
