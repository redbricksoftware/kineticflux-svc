import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  CreateMembershipDTO,
  Organization,
  Role,
  RoleENUM,
  RoleMembership,
  UpdateMembershipDTO,
  User,
} from '@integrationbuilder/shared-dto';
import { Repository } from 'typeorm';

const PLATFORM_ROLES: ReadonlySet<RoleENUM> = new Set([RoleENUM.PLATFORM_ADMIN, RoleENUM.SUPER_ADMIN]);

@Injectable()
export class MembershipService {
  constructor(
    @InjectRepository(RoleMembership) private readonly membershipRepo: Repository<RoleMembership>,
    @InjectRepository(RoleMembership, 'read') private readonly membershipReadRepo: Repository<RoleMembership>,
    @InjectRepository(Organization, 'read') private readonly orgReadRepo: Repository<Organization>,
    @InjectRepository(User, 'read') private readonly userReadRepo: Repository<User>,
    @InjectRepository(Role, 'read') private readonly roleReadRepo: Repository<Role>,
  ) {}

  async list(organizationId: string): Promise<RoleMembership[]> {
    return this.membershipReadRepo.find({ where: { organizationId } });
  }

  async create(organizationId: string, dto: CreateMembershipDTO): Promise<RoleMembership> {
    if (PLATFORM_ROLES.has(dto.roleENUM)) {
      throw new BadRequestException(
        `Role ${dto.roleENUM} is platform-scoped — use POST /admin/users/:userId/platform-role.`,
      );
    }
    const org = await this.orgReadRepo.findOne({ where: { organizationId } });
    if (!org) throw new NotFoundException(`Organization not found: ${organizationId}`);

    const user = await this.userReadRepo.findOne({ where: { userId: dto.userId } });
    if (!user) throw new NotFoundException(`User not found: ${dto.userId}`);

    const role = await this.roleReadRepo.findOne({ where: { roleENUM: dto.roleENUM } });
    if (!role) throw new NotFoundException(`Role ${dto.roleENUM} not seeded.`);

    const dup = await this.membershipReadRepo.findOne({
      where: { userId: dto.userId, organizationId, isActive: true },
    });
    if (dup) throw new ConflictException(`User ${dto.userId} already has active membership in ${organizationId}.`);

    return this.membershipRepo.save(
      this.membershipRepo.create({
        userId: dto.userId,
        organizationId,
        roleId: role.roleId,
        isActive: true,
      }),
    );
  }

  async update(organizationId: string, roleMembershipId: string, dto: UpdateMembershipDTO): Promise<RoleMembership> {
    const m = await this.membershipReadRepo.findOne({ where: { roleMembershipId } });
    if (!m || m.organizationId !== organizationId) {
      throw new NotFoundException(`Membership not found: ${roleMembershipId}`);
    }

    const patch: { roleId?: string; isActive?: boolean; deactivatedAt?: Date } = {};
    if (dto.roleENUM !== undefined) {
      if (PLATFORM_ROLES.has(dto.roleENUM)) {
        throw new BadRequestException(`Role ${dto.roleENUM} is platform-scoped.`);
      }
      const role = await this.roleReadRepo.findOne({ where: { roleENUM: dto.roleENUM } });
      if (!role) throw new NotFoundException(`Role ${dto.roleENUM} not seeded.`);
      patch.roleId = role.roleId;
    }
    if (dto.isActive !== undefined) {
      patch.isActive = dto.isActive;
      if (!dto.isActive) patch.deactivatedAt = new Date();
    }

    await this.membershipRepo.update({ roleMembershipId }, patch);
    const refreshed = await this.membershipReadRepo.findOne({ where: { roleMembershipId } });
    if (!refreshed) throw new NotFoundException(`Membership disappeared: ${roleMembershipId}`);
    return refreshed;
  }

  async delete(organizationId: string, roleMembershipId: string): Promise<void> {
    const m = await this.membershipReadRepo.findOne({ where: { roleMembershipId } });
    if (!m || m.organizationId !== organizationId) {
      throw new NotFoundException(`Membership not found: ${roleMembershipId}`);
    }
    await this.membershipRepo.delete({ roleMembershipId });
  }
}
