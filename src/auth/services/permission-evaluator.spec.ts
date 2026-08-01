import { PermissionENUM } from '@kineticflux/shared-dto';
import { evaluateUserPermissions } from './permission-evaluator.js';
import { PLATFORM_EXCLUDED_PERMISSIONS } from './platformExcludedPermissions.js';

const orgA = '00000000-0000-0000-0000-00000000000a';
const orgB = '00000000-0000-0000-0000-00000000000b';

describe('evaluateUserPermissions', () => {
  const user = {
    sub: 'u1',
    userPermissions: [
      { organizationId: orgA, permissions: [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT] },
      { organizationId: null, permissions: [PermissionENUM.DASHBOARD_VIEW] }, // platform-scoped
    ],
  };

  it('returns true when user has the required permission in the org', () => {
    expect(evaluateUserPermissions(user, orgA, { requireAny: [PermissionENUM.FLOW_READ] })).toBe(true);
  });

  it('returns false when user has the permission only in a different org', () => {
    expect(evaluateUserPermissions(user, orgB, { requireAny: [PermissionENUM.FLOW_READ] })).toBe(false);
  });

  it('treats platform-scoped (organizationId: null) permissions as applying to every org', () => {
    expect(evaluateUserPermissions(user, orgB, { requireAny: [PermissionENUM.DASHBOARD_VIEW] })).toBe(true);
  });

  it('SUPER_ADMIN_SUPER_ADMIN short-circuits to true regardless of requireAny/requireAll', () => {
    const superAdmin = { sub: 'sa', userPermissions: [{ organizationId: null, permissions: [PermissionENUM.SUPER_ADMIN_SUPER_ADMIN] }] };
    expect(evaluateUserPermissions(superAdmin, orgB, { requireAny: [PermissionENUM.FLOW_READ] })).toBe(true);
    expect(evaluateUserPermissions(superAdmin, orgB, { requireAll: [PermissionENUM.SECRET_MANAGE, PermissionENUM.MEMBERSHIP_MANAGE] })).toBe(true);
  });

  // ST-RBAC-5 / vault-isolation §11.4: the wildcard must NOT auto-satisfy the
  // per-org vault-key permissions, or a platform super-admin could initialize/
  // rotate any org's vault token to a known value (defeating the threat model).
  describe('vault-key permissions are exempt from the SUPER_ADMIN_SUPER_ADMIN wildcard', () => {
    const superAdmin = { sub: 'sa', userPermissions: [{ organizationId: null, permissions: [PermissionENUM.SUPER_ADMIN_SUPER_ADMIN] }] };

    it('denies super-admin MANAGE_ORG_VAULT despite the wildcard (requireAny + requireAll)', () => {
      expect(evaluateUserPermissions(superAdmin, orgA, { requireAny: [PermissionENUM.MANAGE_ORG_VAULT] })).toBe(false);
      expect(evaluateUserPermissions(superAdmin, orgA, { requireAll: [PermissionENUM.MANAGE_ORG_VAULT] })).toBe(false);
    });

    it('denies super-admin VIEW_ORG_VAULT_STATUS despite the wildcard', () => {
      expect(evaluateUserPermissions(superAdmin, orgA, { requireAny: [PermissionENUM.VIEW_ORG_VAULT_STATUS] })).toBe(false);
    });

    it('denies super-admin even when a vault perm is bundled with a perm it does hold', () => {
      // touching an exempt perm disables the wildcard for the whole check; requireAll then fails.
      expect(evaluateUserPermissions(superAdmin, orgA, { requireAll: [PermissionENUM.MANAGE_ORG_VAULT, PermissionENUM.FLOW_READ] })).toBe(false);
    });

    it('still grants super-admin every NON-vault permission via the wildcard', () => {
      expect(evaluateUserPermissions(superAdmin, orgA, { requireAny: [PermissionENUM.SECRET_MANAGE] })).toBe(true);
      expect(evaluateUserPermissions(superAdmin, orgA, { requireAll: [PermissionENUM.SECRET_MANAGE, PermissionENUM.MEMBERSHIP_MANAGE] })).toBe(true);
    });

    it('still grants a real org ADMIN/OWNER the vault perms via their genuine org-scoped grant', () => {
      const orgAdmin = { sub: 'oa', userPermissions: [{ organizationId: orgA, permissions: [PermissionENUM.MANAGE_ORG_VAULT, PermissionENUM.VIEW_ORG_VAULT_STATUS] }] };
      expect(evaluateUserPermissions(orgAdmin, orgA, { requireAny: [PermissionENUM.MANAGE_ORG_VAULT] })).toBe(true);
      expect(evaluateUserPermissions(orgAdmin, orgA, { requireAny: [PermissionENUM.VIEW_ORG_VAULT_STATUS] })).toBe(true);
      // ...but not for a DIFFERENT org (org-scoped grant does not leak cross-org).
      expect(evaluateUserPermissions(orgAdmin, orgB, { requireAny: [PermissionENUM.MANAGE_ORG_VAULT] })).toBe(false);
    });

    it('denies a super-admin who is ALSO an org ADMIN the vault perm on a DIFFERENT org', () => {
      // The exact bryce@redbricksoftware.com shape: super-admin platform-wide + Acme ADMIN.
      // Must still be denied vault on Globex (where they have no org grant).
      const superAdminPlusOrgAdmin = {
        sub: 'mix',
        userPermissions: [
          { organizationId: null, permissions: [PermissionENUM.SUPER_ADMIN_SUPER_ADMIN] },
          { organizationId: orgA, permissions: [PermissionENUM.MANAGE_ORG_VAULT, PermissionENUM.VIEW_ORG_VAULT_STATUS] },
        ],
      };
      expect(evaluateUserPermissions(superAdminPlusOrgAdmin, orgA, { requireAny: [PermissionENUM.MANAGE_ORG_VAULT] })).toBe(true); // legit on their own org
      expect(evaluateUserPermissions(superAdminPlusOrgAdmin, orgB, { requireAny: [PermissionENUM.MANAGE_ORG_VAULT] })).toBe(false); // bypass no longer rescues cross-org
      expect(evaluateUserPermissions(superAdminPlusOrgAdmin, orgB, { requireAny: [PermissionENUM.SECRET_MANAGE] })).toBe(true); // non-vault wildcard intact
    });
  });

  // FU-3 (2026-06-05 web-GA follow-ups, ST-RBAC-5 rec #2): the evaluator's internal
  // `WILDCARD_EXEMPT_PERMISSIONS` is not exported, so this asserts SET-EQUALITY
  // behaviorally — for every real PermissionENUM member, the wildcard denies it
  // if and only if it is in `PLATFORM_EXCLUDED_PERMISSIONS`. If a future edit
  // re-inlines a literal Set in permission-evaluator.ts instead of importing the
  // shared constant, any divergence fails here instead of reopening the
  // vault-isolation bypass silently.
  describe('WILDCARD_EXEMPT_PERMISSIONS stays in sync with PLATFORM_EXCLUDED_PERMISSIONS (FU-3)', () => {
    const superAdmin = { sub: 'sa', userPermissions: [{ organizationId: null, permissions: [PermissionENUM.SUPER_ADMIN_SUPER_ADMIN] }] };

    it.each(Object.values(PermissionENUM))('wildcard grant/denial for %s matches PLATFORM_EXCLUDED_PERMISSIONS membership', (perm) => {
      const granted = evaluateUserPermissions(superAdmin, orgA, { requireAny: [perm] });
      expect(granted).toBe(!PLATFORM_EXCLUDED_PERMISSIONS.has(perm));
    });
  });

  it('requireAll: every listed permission must be present', () => {
    expect(evaluateUserPermissions(user, orgA, { requireAll: [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT] })).toBe(true);
    expect(evaluateUserPermissions(user, orgA, { requireAll: [PermissionENUM.FLOW_READ, PermissionENUM.SECRET_MANAGE] })).toBe(false);
  });

  it('neither requireAny nor requireAll provided returns false (matches guard semantics for no-metadata routes)', () => {
    expect(evaluateUserPermissions(user, orgA, {})).toBe(false);
  });

  it('empty userPermissions returns false', () => {
    expect(evaluateUserPermissions({ sub: 'u2', userPermissions: [] }, orgA, { requireAny: [PermissionENUM.FLOW_READ] })).toBe(false);
  });

  it('null organizationId argument scopes only to platform-scoped entries', () => {
    expect(evaluateUserPermissions(user, null, { requireAny: [PermissionENUM.DASHBOARD_VIEW] })).toBe(true);
    expect(evaluateUserPermissions(user, null, { requireAny: [PermissionENUM.FLOW_READ] })).toBe(false);
  });
});
