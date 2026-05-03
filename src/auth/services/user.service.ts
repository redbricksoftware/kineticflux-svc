import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { RoleMembership, User } from '@integrationbuilder/shared-dto';
import { UserPermissionEntryDTO } from '@integrationbuilder/shared-dto';
import { Repository } from 'typeorm';

@Injectable()
export class UserService {
  constructor(
    @InjectRepository(User, 'read')
    private readonly userReadRepo: Repository<User>,
    @InjectRepository(RoleMembership, 'read')
    private readonly membershipReadRepo: Repository<RoleMembership>,
  ) {}

  async findActiveByEmail(emailOrUserName: string): Promise<User | null> {
    const row = await this.userReadRepo.findOne({ where: { emailOrUserName } });
    return row && row.isAccountActive ? row : null;
  }

  async findActiveById(userId: string): Promise<User | null> {
    const row = await this.userReadRepo.findOne({ where: { userId } });
    return row && row.isAccountActive ? row : null;
  }

  async computeUserPermissions(
    userId: string,
  ): Promise<UserPermissionEntryDTO[]> {
    const memberships = await this.membershipReadRepo.find({
      where: { userId, isActive: true },
      relations: { role: { rolePermissions: { permission: true } } },
    });

    // Group by organizationId (treat undefined/null as the same "platform" bucket).
    const byOrg = new Map<string | null, Set<string>>();
    for (const m of memberships) {
      if (m.isActive !== true) continue;
      const orgKey: string | null = m.organizationId ?? null;
      if (!byOrg.has(orgKey)) byOrg.set(orgKey, new Set());
      const set = byOrg.get(orgKey)!;
      for (const rp of m.role?.rolePermissions ?? []) {
        if (rp.permission?.permissionENUM)
          set.add(rp.permission.permissionENUM);
      }
    }

    return Array.from(byOrg.entries()).map(([organizationId, perms]) => ({
      organizationId,
      permissions: Array.from(perms) as UserPermissionEntryDTO['permissions'],
    }));
  }
}
