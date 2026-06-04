import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { RoleENUM, RoleMembership } from '@kineticflux/shared-dto';

type PlatformRoleENUM = RoleENUM.PLATFORM_ADMIN | RoleENUM.SUPER_ADMIN;

const PLATFORM_ROLES: ReadonlySet<RoleENUM> = new Set([RoleENUM.PLATFORM_ADMIN, RoleENUM.SUPER_ADMIN]);

/** Type predicate so a positive check narrows the value to the platform-role
 *  union — lets `req.platformRole` be assigned without an `as` cast. */
function isPlatformRole(role: RoleENUM | null | undefined): role is PlatformRoleENUM {
  return role != null && PLATFORM_ROLES.has(role);
}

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
    const roleENUM = membership?.role?.roleENUM;
    if (!isPlatformRole(roleENUM)) {
      throw new ForbiddenException('Platform-admin role required.');
    }
    // roleENUM is narrowed to PlatformRoleENUM by the isPlatformRole predicate,
    // so no `as` cast is needed (svc-auth-rbac-16).
    (req as unknown as { platformRole: PlatformRoleENUM }).platformRole = roleENUM;
    return true;
  }
}
