import { In, type EntityManager } from 'typeorm';
import { RoleMembership } from '@kineticflux/shared-dto';

/**
 * What the members of an organization may call each of these people, who did something in it. Every read that
 * turns a user id into a name for members goes through here (web-046-06, svc-937-01).
 *
 * Only people of the organization, also those who left it, have a name here; anybody else (platform staff, a
 * deleted user) is null. So is a person whose name is missing or is just the e-mail address, which is for
 * administrators only (svc-937-02).
 */
export async function namesOfMembers(em: EntityManager, organizationId: string, userIds: (string | null | undefined)[]): Promise<(userId: string | null | undefined) => string | null> {
  const ids = [...new Set(userIds.filter((id): id is string => !!id))];
  const members = ids.length ? await em.find(RoleMembership, { where: { organizationId, userId: In(ids) }, relations: { user: true } }) : [];
  const names = new Map<string, string>();
  for (const { userId, user } of members) {
    const name = user?.name?.trim();
    if (name && name.toLowerCase() !== user.emailOrUserName?.trim().toLowerCase()) names.set(userId, name);
  }
  return (userId) => (userId && names.get(userId)) || null;
}
