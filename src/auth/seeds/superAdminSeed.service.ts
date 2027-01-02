import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { IsNull, Repository } from 'typeorm';

@Injectable()
export class SuperAdminSeedService {
  private readonly logger = new Logger(SuperAdminSeedService.name);

  constructor(
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectRepository(Role) private readonly roleRepo: Repository<Role>,
    @InjectRepository(RoleMembership)
    private readonly membershipRepo: Repository<RoleMembership>,
  ) {}

  /** After RbacSeedService, which creates the role: AuthModule keeps the order. */
  async seed(): Promise<void> {
    const superRole = await this.roleRepo.findOne({
      where: { roleENUM: RoleENUM.SUPER_ADMIN },
    });
    if (!superRole) {
      this.logger.warn('SUPER_ADMIN role not seeded yet — skipping super-admin bootstrap.');
      return;
    }

    const existingActive = await this.membershipRepo.findOne({
      where: {
        roleId: superRole.roleId,
        organizationId: IsNull(),
        isActive: true,
      },
    });
    if (existingActive) {
      this.logger.log('Super-admin already present; skipping bootstrap.');
      return;
    }

    if (process.env.FIRST_ACCOUNT_CODE) return; // the first account is made in the browser, see FirstAccountService

    const email = process.env.SUPER_ADMIN_EMAIL;
    const passwordHash = process.env.SUPER_ADMIN_PASSWORD_HASH;
    if (!email || !passwordHash) {
      this.logger.warn('SUPER_ADMIN_EMAIL and/or SUPER_ADMIN_PASSWORD_HASH not set — skipping super-admin bootstrap.');
      return;
    }

    let user = await this.userRepo.findOne({
      where: { emailOrUserName: email },
    });
    if (!user) {
      const created = this.userRepo.create({
        emailOrUserName: email,
        name: 'Super Admin',
        hashedPassword: passwordHash,
        userVerified: true,
        isAccountActive: true,
        tokenVersion: 0,
      });
      user = await this.userRepo.save(created);
      this.logger.log(`Created bootstrap super-admin user ${email}.`);
    }

    await this.membershipRepo.save(
      this.membershipRepo.create({
        userId: user.userId,
        roleId: superRole.roleId,
        organizationId: null,
        isActive: true,
      }),
    );
    this.logger.log(`Granted SUPER_ADMIN platform role to ${email}.`);
  }
}
