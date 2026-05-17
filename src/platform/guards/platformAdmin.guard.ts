import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { RoleMembership } from '@kineticflux/shared-dto';

const PLATFORM_ROLES = new Set(['PLATFORM_ADMIN', 'SUPER_ADMIN']);

@Injectable()
export class PlatformAdminGuard implements CanActivate {
  constructor(
    @InjectRepository(RoleMembership, 'read')
    private readonly memberships: Repository<RoleMembership>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<{ user?: { userId: string } }>();
    if (!req.user?.userId) {
      throw new UnauthorizedException('Authentication required.');
    }
    const membership = await this.memberships.findOne({
      where: { userId: req.user.userId, organizationId: IsNull() },
      relations: ['role'],
    });
    if (!membership || !membership.role || !PLATFORM_ROLES.has(membership.role.name)) {
      throw new ForbiddenException('Platform-admin role required.');
    }
    (req as unknown as { platformRole: 'PLATFORM_ADMIN' | 'SUPER_ADMIN' }).platformRole = membership.role.name as
      | 'PLATFORM_ADMIN'
      | 'SUPER_ADMIN';
    return true;
  }
}
