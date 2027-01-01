import { PermissionENUM, Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import type { EntityManager } from 'typeorm';
import { evaluateRoleGrant, grantableOrgRoles } from './roleGrantPolicy.js';

function makeRole(roleENUM: RoleENUM, perms: PermissionENUM[]): Role {
  return {
    roleId: `role-${roleENUM.toLowerCase()}`,
    roleENUM,
    name: roleENUM,
    rolePermissions: perms.map((permissionENUM) => ({ permission: { permissionENUM } })),
  } as unknown as Role;
}

const OWNER_ROLE = makeRole(RoleENUM.OWNER, [PermissionENUM.ORGANIZATION_READ, PermissionENUM.MEMBERSHIP_MANAGE, PermissionENUM.MANAGE_ORG_VAULT, PermissionENUM.VIEW_ORG_VAULT_STATUS, PermissionENUM.FLOW_READ]);
const ADMIN_ROLE = makeRole(RoleENUM.ADMIN, [PermissionENUM.ORGANIZATION_READ, PermissionENUM.MEMBERSHIP_MANAGE, PermissionENUM.MANAGE_ORG_VAULT, PermissionENUM.VIEW_ORG_VAULT_STATUS, PermissionENUM.FLOW_READ]);
const MEMBER_ROLE = makeRole(RoleENUM.MEMBER, [PermissionENUM.ORGANIZATION_READ, PermissionENUM.VIEW_ORG_VAULT_STATUS, PermissionENUM.FLOW_READ]);
const VIEWER_ROLE = makeRole(RoleENUM.VIEWER, [PermissionENUM.ORGANIZATION_READ]);
const EMPTY_ROLE = makeRole(RoleENUM.MEMBER, []);
const PLATFORM_ADMIN_ROLE = makeRole(RoleENUM.PLATFORM_ADMIN, [PermissionENUM.MEMBERSHIP_MANAGE, PermissionENUM.ORGANIZATION_READ]);

function makeEm(opts: { users: User[]; memberships: RoleMembership[] }): EntityManager {
  return {
    findOne: jest.fn((entity: unknown, query: { where?: Record<string, unknown> }) => {
      const where = query?.where ?? {};
      if (entity === User) {
        return Promise.resolve(opts.users.find((u) => u.userId === where.userId) ?? null);
      }
      if (entity === RoleMembership) {
        return Promise.resolve(
          opts.memberships.find((m) => {
            const orgMatch = typeof where.organizationId === 'object' && where.organizationId !== null && '_type' in where.organizationId ? m.organizationId === null : m.organizationId === where.organizationId;
            return m.userId === where.userId && orgMatch && m.isActive === where.isActive;
          }) ?? null,
        );
      }
      return Promise.resolve(null);
    }),
    find: jest.fn((entity: unknown, query: { where?: Record<string, unknown> }) => {
      const where = query?.where ?? {};
      if (entity === RoleMembership) {
        return Promise.resolve(
          opts.memberships.filter((m) => {
            const orgMatch = typeof where.organizationId === 'object' && where.organizationId !== null && '_type' in where.organizationId ? m.organizationId === null : m.organizationId === where.organizationId;
            return m.userId === where.userId && orgMatch && m.isActive === where.isActive;
          }),
        );
      }
      return Promise.resolve([]);
    }),
  } as unknown as EntityManager;
}

describe('roleGrantPolicy', () => {
  const orgId = 'org-1';
  const activeOwner = { userId: 'u-owner', isAccountActive: true } as User;
  const activeAdmin = { userId: 'u-admin', isAccountActive: true } as User;
  const activeStaff = { userId: 'u-staff', isAccountActive: true } as User;
  const activeMember = { userId: 'u-member', isAccountActive: true } as User;
  const closedOwner = { userId: 'u-closed', isAccountActive: false } as User;

  const memberships: RoleMembership[] = [
    { userId: 'u-owner', organizationId: orgId, isActive: true, role: OWNER_ROLE } as RoleMembership,
    { userId: 'u-admin', organizationId: orgId, isActive: true, role: ADMIN_ROLE } as RoleMembership,
    { userId: 'u-member', organizationId: orgId, isActive: true, role: MEMBER_ROLE } as RoleMembership,
    { userId: 'u-closed', organizationId: orgId, isActive: true, role: OWNER_ROLE } as RoleMembership,
    { userId: 'u-staff', organizationId: null, isActive: true, role: PLATFORM_ADMIN_ROLE } as RoleMembership,
  ];

  const em = makeEm({ users: [activeOwner, activeAdmin, activeStaff, activeMember, closedOwner], memberships });

  it('fails closed on empty rolePermissions relation', async () => {
    const res = await evaluateRoleGrant({ em, organizationId: orgId, actorUserId: 'u-owner', actingUserId: 'u-owner', role: EMPTY_ROLE, targetUserId: null });
    expect(res.allowed).toBe(false);
    if (!res.allowed) expect(res.reason).toBe('empty_role_permissions_relation');
  });

  it('allows org OWNER to grant OWNER and org ADMIN to grant ADMIN but not OWNER', async () => {
    expect((await evaluateRoleGrant({ em, organizationId: orgId, actorUserId: 'u-owner', actingUserId: 'u-owner', role: OWNER_ROLE, targetUserId: null })).allowed).toBe(true);
    expect((await evaluateRoleGrant({ em, organizationId: orgId, actorUserId: 'u-admin', actingUserId: 'u-admin', role: ADMIN_ROLE, targetUserId: null })).allowed).toBe(true);
    const adminGrantOwner = await evaluateRoleGrant({ em, organizationId: orgId, actorUserId: 'u-admin', actingUserId: 'u-admin', role: OWNER_ROLE, targetUserId: null });
    expect(adminGrantOwner.allowed).toBe(false);
    if (!adminGrantOwner.allowed) expect(adminGrantOwner.reason).toBe('only_an_owner_manages_owners');
  });

  it('allows platform staff without org membership to grant non-vault roles only when requireLiveGrantor is true', async () => {
    expect((await evaluateRoleGrant({ em, organizationId: orgId, actorUserId: 'u-staff', actingUserId: 'u-staff', role: MEMBER_ROLE, targetUserId: null, requireLiveGrantor: true })).allowed).toBe(true);
    const vaultRes = await evaluateRoleGrant({ em, organizationId: orgId, actorUserId: 'u-staff', actingUserId: 'u-staff', role: ADMIN_ROLE, targetUserId: null, requireLiveGrantor: true });
    expect(vaultRes.allowed).toBe(false);
    if (!vaultRes.allowed) expect(vaultRes.reason).toBe('platform_derived_cross_org_vault_role');
  });

  it('denies a live grantor who is inactive or lost MEMBERSHIP_MANAGE', async () => {
    const inactive = await evaluateRoleGrant({ em, organizationId: orgId, actorUserId: 'u-closed', actingUserId: 'u-closed', role: MEMBER_ROLE, targetUserId: null, requireLiveGrantor: true });
    expect(inactive.allowed).toBe(false);
    if (!inactive.allowed) expect(inactive.reason).toBe('inviter_inactive');

    const demoted = await evaluateRoleGrant({ em, organizationId: orgId, actorUserId: 'u-member', actingUserId: 'u-member', role: VIEWER_ROLE, targetUserId: null, requireLiveGrantor: true });
    expect(demoted.allowed).toBe(false);
    if (!demoted.allowed) expect(demoted.reason).toBe('inviter_lost_authority');
  });

  it('computes grantableOrgRoles directly from the shared policy', async () => {
    const allRoles = [OWNER_ROLE, ADMIN_ROLE, MEMBER_ROLE, VIEWER_ROLE, PLATFORM_ADMIN_ROLE];
    expect(await grantableOrgRoles(em, 'u-owner', orgId, allRoles)).toEqual([RoleENUM.OWNER, RoleENUM.ADMIN, RoleENUM.MEMBER, RoleENUM.VIEWER]);
    expect(await grantableOrgRoles(em, 'u-admin', orgId, allRoles)).toEqual([RoleENUM.ADMIN, RoleENUM.MEMBER, RoleENUM.VIEWER]);
    expect(await grantableOrgRoles(em, 'u-staff', orgId, allRoles)).toEqual([RoleENUM.MEMBER, RoleENUM.VIEWER]);
    expect(await grantableOrgRoles(em, 'u-member', orgId, allRoles)).toEqual([]);
  });
});
