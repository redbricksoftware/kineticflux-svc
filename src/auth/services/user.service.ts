import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { RoleMembership, User } from '@kineticflux/shared-dto';
import { UserPermissionEntryDTO } from '@kineticflux/shared-dto';
import { type EntityManager, Repository } from 'typeorm';

@Injectable()
export class UserService {
  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(RoleMembership)
    private readonly membershipRepo: Repository<RoleMembership>,
  ) {}

  async findActiveByEmail(emailOrUserName: string): Promise<User | null> {
    // Case-insensitive login (H3): match on LOWER(emailOrUserName) so
    // Jane@acme.com and jane@acme.com resolve to the same account. This hits the
    // functional unique index UQ_users_emailOrUserName (LOWER(emailOrUserName)).
    const row = await this.userRepo.createQueryBuilder('u').where('LOWER(u.emailOrUserName) = LOWER(:email)', { email: emailOrUserName }).getOne();
    return row && row.isAccountActive ? row : null;
  }

  async findActiveById(userId: string): Promise<User | null> {
    const row = await this.userRepo.findOne({ where: { userId } });
    return row && row.isAccountActive ? row : null;
  }

  /** `em`: read with it, from the primary and after the locks of its transaction. */
  async computeUserPermissions(userId: string, em?: EntityManager): Promise<UserPermissionEntryDTO[]> {
    // Cross-org by design: rolls up every active membership a user has across
    // every org (plus platform-level memberships with NULL organizationId) so
    // the JWT can carry one userPermissions entry per org. The `@cross-org:`
    // marker opts this query out of the MissingOrgFilter guard.
    // Reads from the primary (writer) connection so revocations take effect immediately.
    const memberships = await (em?.getRepository(RoleMembership) ?? this.membershipRepo)
      .createQueryBuilder('m')
      .comment('@cross-org: identity-layer permission roll-up across all orgs')
      .leftJoinAndSelect('m.role', 'role')
      .leftJoinAndSelect('role.rolePermissions', 'rp')
      .leftJoinAndSelect('rp.permission', 'p')
      .leftJoin('m.organization', 'o') // finds no deleted one (svc-073-02)
      .where('m.userId = :userId', { userId })
      .andWhere('m.isActive = :active', { active: true })
      .andWhere('(m.organizationId IS NULL OR o.organizationId IS NOT NULL)')
      .getMany();

    // Group by organizationId (treat undefined/null as the same "platform" bucket).
    const byOrg = new Map<string | null, Set<string>>();
    for (const m of memberships) {
      if (m.isActive !== true) continue;
      const orgKey: string | null = m.organizationId ?? null;
      if (!byOrg.has(orgKey)) byOrg.set(orgKey, new Set());
      const set = byOrg.get(orgKey)!;
      for (const rp of m.role?.rolePermissions ?? []) {
        if (rp.permission?.permissionENUM) set.add(rp.permission.permissionENUM);
      }
    }

    return Array.from(byOrg.entries()).map(([organizationId, perms]) => ({
      organizationId,
      permissions: Array.from(perms) as UserPermissionEntryDTO['permissions'],
    }));
  }
}
