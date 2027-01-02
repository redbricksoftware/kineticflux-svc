import { PermissionENUM, RoleENUM, type Template, TemplateScopeENUM } from '@kineticflux/shared-dto';
import { canEditTemplate, type TemplateEditCaller } from './templatePermissions.js';

function caller(opts: { actingUserId: string; platformPermissions?: PermissionENUM[]; orgRoles?: Record<string, RoleENUM[]> }): TemplateEditCaller {
  return {
    actingUserId: opts.actingUserId,
    hasPlatformPermission: (p) => opts.platformPermissions?.includes(p) ?? false,
    hasOrgRole: (orgId, roles) => (opts.orgRoles?.[orgId] ?? []).some((r) => roles.includes(r)),
  };
}

function platformTemplate(): Template {
  return {
    templateId: 't1',
    scope: TemplateScopeENUM.PLATFORM,
    organizationId: null,
    createdBy: 'u-author',
  } as Template;
}
function orgTemplate(orgId: string, createdBy = 'u-author'): Template {
  return {
    templateId: 't2',
    scope: TemplateScopeENUM.ORG,
    organizationId: orgId,
    createdBy,
  } as Template;
}

describe('canEditTemplate', () => {
  it('PLATFORM_ADMIN can edit anything', () => {
    const u = caller({
      actingUserId: 'u',
      platformPermissions: [PermissionENUM.PLATFORM_ADMIN],
    });
    expect(canEditTemplate(u, platformTemplate())).toBe(true);
    expect(canEditTemplate(u, orgTemplate('o1'))).toBe(true);
  });

  it('only PLATFORM_ADMIN can edit a COMMUNITY template, not its author', () => {
    const shared = { ...orgTemplate('o1', 'u'), scope: TemplateScopeENUM.COMMUNITY } as Template;
    expect(canEditTemplate(caller({ actingUserId: 'u', orgRoles: { o1: [RoleENUM.OWNER] } }), shared)).toBe(false);
    expect(canEditTemplate(caller({ actingUserId: 'x', platformPermissions: [PermissionENUM.PLATFORM_ADMIN] }), shared)).toBe(true);
  });

  it('non-admin cannot edit a PLATFORM template', () => {
    const u = caller({ actingUserId: 'u', orgRoles: { o1: [RoleENUM.ADMIN] } });
    expect(canEditTemplate(u, platformTemplate())).toBe(false);
  });

  it('org ADMIN can edit any org-scoped template in their org', () => {
    const u = caller({ actingUserId: 'u', orgRoles: { o1: [RoleENUM.ADMIN] } });
    expect(canEditTemplate(u, orgTemplate('o1', 'u-other'))).toBe(true);
  });

  it('org OWNER can edit any org-scoped template in their org', () => {
    const u = caller({ actingUserId: 'u', orgRoles: { o1: [RoleENUM.OWNER] } });
    expect(canEditTemplate(u, orgTemplate('o1', 'u-other'))).toBe(true);
  });

  it('MEMBER who is the creator can edit their own org template', () => {
    const u = caller({
      actingUserId: 'u-author',
      orgRoles: { o1: [RoleENUM.MEMBER] },
    });
    expect(canEditTemplate(u, orgTemplate('o1', 'u-author'))).toBe(true);
  });

  it("MEMBER who is not the creator cannot edit somebody else's org template", () => {
    const u = caller({
      actingUserId: 'u-other',
      orgRoles: { o1: [RoleENUM.MEMBER] },
    });
    expect(canEditTemplate(u, orgTemplate('o1', 'u-author'))).toBe(false);
  });

  it('cross-org user cannot edit a foreign org template even as ADMIN of their own', () => {
    const u = caller({ actingUserId: 'u', orgRoles: { o2: [RoleENUM.ADMIN] } });
    expect(canEditTemplate(u, orgTemplate('o1', 'u-author'))).toBe(false);
  });

  it('returns false on data-integrity edge case (ORG scope with null organizationId) for non-admin', () => {
    const u = caller({ actingUserId: 'u' });
    const broken = { ...orgTemplate('o1'), organizationId: null } as Template;
    expect(canEditTemplate(u, broken)).toBe(false);
  });

  it('PLATFORM_ADMIN bypass fires before the null-organizationId guard', () => {
    // Decision-order check: even on a data-integrity edge case
    // (ORG-scoped row with null organizationId), the PLATFORM_ADMIN
    // bypass should still grant edit. Otherwise the order of guards
    // could be silently inverted.
    const u = caller({
      actingUserId: 'u',
      platformPermissions: [PermissionENUM.PLATFORM_ADMIN],
    });
    const broken = { ...orgTemplate('o1'), organizationId: null } as Template;
    expect(canEditTemplate(u, broken)).toBe(true);
  });
});
