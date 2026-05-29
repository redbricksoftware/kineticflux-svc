import { ExecutionContext, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { IsNull, Repository } from 'typeorm';
import { RoleMembership } from '@kineticflux/shared-dto';
import { PlatformAdminGuard } from './platformAdmin.guard.js';

function ctxFor(user: { sub: string } | undefined): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;
}

describe('PlatformAdminGuard', () => {
  let guard: PlatformAdminGuard;
  let repo: jest.Mocked<Pick<Repository<RoleMembership>, 'findOne'>>;

  beforeEach(() => {
    repo = { findOne: jest.fn() };
    guard = new PlatformAdminGuard(repo);
  });

  it('throws Unauthorized when there is no authenticated user on the request', async () => {
    await expect(guard.canActivate(ctxFor(undefined))).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('throws Forbidden when the user has no platform-level RoleMembership', async () => {
    repo.findOne.mockResolvedValue(null);
    await expect(guard.canActivate(ctxFor({ sub: 'u1' }))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('throws Forbidden when the user has an org-scoped role (organizationId != null)', async () => {
    repo.findOne.mockResolvedValue(null);
    await expect(guard.canActivate(ctxFor({ sub: 'u1' }))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('throws Forbidden when role.roleENUM is null', async () => {
    repo.findOne.mockResolvedValue({
      role: { roleENUM: null },
      organizationId: null,
    });
    await expect(guard.canActivate(ctxFor({ sub: 'u1' }))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('returns true when user has platform-level PLATFORM_ADMIN role', async () => {
    repo.findOne.mockResolvedValue({
      role: { roleENUM: 'PLATFORM_ADMIN' },
      organizationId: null,
    });
    await expect(guard.canActivate(ctxFor({ sub: 'u1' }))).resolves.toBe(true);
  });

  it('returns true when user has platform-level SUPER_ADMIN role', async () => {
    repo.findOne.mockResolvedValue({
      role: { roleENUM: 'SUPER_ADMIN' },
      organizationId: null,
    });
    await expect(guard.canActivate(ctxFor({ sub: 'u1' }))).resolves.toBe(true);
  });

  it('only matches an ACTIVE platform RoleMembership (isActive:true in the where) (G14)', async () => {
    // A deactivated platform membership must not pass the guard. We assert the
    // lookup is filtered by isActive:true so a revoked admin row (which would be
    // isActive:false) is never returned by the query in the first place.
    repo.findOne.mockResolvedValue({ role: { roleENUM: 'PLATFORM_ADMIN' }, organizationId: null });
    await guard.canActivate(ctxFor({ sub: 'u1' }));
    expect(repo.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: 'u1', organizationId: IsNull(), isActive: true }),
      }),
    );
  });

  it('attaches platformRole to the request when it accepts', async () => {
    const req: { user: { sub: string }; platformRole?: string } = { user: { sub: 'u1' } };
    const ctx = { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
    repo.findOne.mockResolvedValue({ role: { roleENUM: 'PLATFORM_ADMIN' }, organizationId: null });
    await guard.canActivate(ctx);
    expect(req.platformRole).toBe('PLATFORM_ADMIN');
  });
});
