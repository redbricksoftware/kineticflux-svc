import { PermissionENUM } from '@kineticflux/shared-dto';
import { evaluateUserPermissions } from './permission-evaluator.js';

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
