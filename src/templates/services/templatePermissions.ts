import { PermissionENUM, RoleENUM, type Template, TemplateScopeENUM } from '@kineticflux/shared-dto';

export interface TemplateEditCaller {
  /** Whose templates count as their own: during impersonation the target. */
  actingUserId: string;
  hasPlatformPermission(p: PermissionENUM): boolean;
  /** Returns true when the user has ANY of the supplied roles in the given org. */
  hasOrgRole(orgId: string, roles: RoleENUM[]): boolean;
}

const ORG_EDIT_ROLES: RoleENUM[] = [RoleENUM.ADMIN, RoleENUM.OWNER];

export function canEditTemplate(caller: TemplateEditCaller, template: Template): boolean {
  if (caller.hasPlatformPermission(PermissionENUM.PLATFORM_ADMIN)) return true;
  // What is in the community was reviewed as it is.
  if (template.scope === TemplateScopeENUM.PLATFORM || template.scope === TemplateScopeENUM.COMMUNITY) return false;
  if (template.organizationId == null) return false;
  if (caller.hasOrgRole(template.organizationId, ORG_EDIT_ROLES)) return true;
  return template.createdBy === caller.actingUserId;
}
