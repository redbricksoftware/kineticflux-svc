import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { RoleENUM, RoleMembership } from '@kineticflux/shared-dto';

const PLATFORM_ROLES: ReadonlySet<RoleENUM> = new Set([RoleENUM.PLATFORM_ADMIN, RoleENUM.SUPER_ADMIN]);

@Injectable()
export class PlatformAdminGuard implements CanActivate {
  constructor(
    @InjectRepository(RoleMembership, 'read')
    private readonly memberships: Repository<RoleMembership>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<{ user?: { sub: string } }>();
    if (!req.user?.sub) {
      throw new UnauthorizedException('Authentication required.');
    }
    const membership = await this.memberships.findOne({
      where: { userId: req.user.sub, organizationId: IsNull(), isActive: true },
      relations: {
        role: true,
      },
    });
    if (!membership || !membership.role || membership.role.roleENUM === null || !PLATFORM_ROLES.has(membership.role.roleENUM)) {
      throw new ForbiddenException('Platform-admin role required.');
    }
    (req as unknown as { platformRole: 'PLATFORM_ADMIN' | 'SUPER_ADMIN' }).platformRole = membership.role.roleENUM as 'PLATFORM_ADMIN' | 'SUPER_ADMIN';
    return true;
  }
}
