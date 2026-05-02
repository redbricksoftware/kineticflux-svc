import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  CreateUserDTO,
  Role,
  RoleENUM,
  RoleMembership,
  UpdateUserDTO,
  User,
} from '@integrationbuilder/shared-dto';
import * as bcrypt from 'bcrypt';
import { IsNull, Repository } from 'typeorm';

const PLATFORM_ROLES: ReadonlySet<RoleENUM> = new Set([RoleENUM.PLATFORM_ADMIN, RoleENUM.SUPER_ADMIN]);
const PASSWORD_BCRYPT_ROUNDS = 10;

@Injectable()
export class AdminUserService {
  constructor(
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectRepository(User, 'read') private readonly userReadRepo: Repository<User>,
    @InjectRepository(Role, 'read') private readonly roleReadRepo: Repository<Role>,
    @InjectRepository(RoleMembership) private readonly membershipRepo: Repository<RoleMembership>,
    @InjectRepository(RoleMembership, 'read') private readonly membershipReadRepo: Repository<RoleMembership>,
  ) {}

  list(): Promise<User[]> {
    return this.userReadRepo.find();
  }

  async get(userId: string): Promise<User> {
    const row = await this.userReadRepo.findOne({ where: { userId } });
    if (!row) throw new NotFoundException(`User not found: ${userId}`);
    return row;
  }

  async create(dto: CreateUserDTO): Promise<User> {
    const existing = await this.userReadRepo.findOne({ where: { emailOrUserName: dto.emailOrUserName } });
    if (existing) throw new ConflictException(`User with email ${dto.emailOrUserName} already exists.`);

    const hashedPassword = await bcrypt.hash(dto.temporaryPassword, PASSWORD_BCRYPT_ROUNDS);
    const entity = this.userRepo.create({
      emailOrUserName: dto.emailOrUserName,
      name: dto.name,
      hashedPassword,
      userVerified: true,
      isAccountActive: true,
      tokenVersion: 0,
    });
    return this.userRepo.save(entity);
  }

  async update(userId: string, dto: UpdateUserDTO): Promise<User> {
    await this.get(userId); // 404 guard
    const patch: { name?: string; isAccountActive?: boolean } = {};
    if (dto.name !== undefined) patch.name = dto.name;
    if (dto.isAccountActive !== undefined) patch.isAccountActive = dto.isAccountActive;
    await this.userRepo.update({ userId }, patch);
    return this.get(userId);
  }

  async grantPlatformRole(userId: string, roleENUM: RoleENUM): Promise<RoleMembership> {
    if (!PLATFORM_ROLES.has(roleENUM)) {
      throw new BadRequestException(`Role ${roleENUM} is org-scoped — use POST /organizations/:orgId/memberships.`);
    }
    await this.get(userId); // 404 guard
    const role = await this.roleReadRepo.findOne({ where: { roleENUM } });
    if (!role) throw new NotFoundException(`Role ${roleENUM} not found (seed missing?)`);

    const existing = await this.membershipReadRepo.findOne({
      where: { userId, roleId: role.roleId, organizationId: IsNull(), isActive: true },
    });
    if (existing) throw new ConflictException(`User ${userId} already has active platform role ${roleENUM}.`);

    const created = this.membershipRepo.create({
      userId,
      roleId: role.roleId,
      organizationId: null as unknown as undefined,
      isActive: true,
    });
    return this.membershipRepo.save(created);
  }

  async revokePlatformRole(userId: string, roleMembershipId: string): Promise<void> {
    const m = await this.membershipReadRepo.findOne({ where: { roleMembershipId } });
    if (!m || m.userId !== userId || (m.organizationId ?? null) !== null) {
      throw new NotFoundException(`Platform role membership not found: ${roleMembershipId}`);
    }
    await this.membershipRepo.update(
      { roleMembershipId },
      { isActive: false, deactivatedAt: new Date() },
    );
  }
}
