import { ExecutionContext, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { IsNull, Repository } from 'typeorm';
import { RoleENUM, RoleMembership } from '@kineticflux/shared-dto';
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
    // P1: cast the Pick mock bag to the full Repository type at the constructor seam
    guard = new PlatformAdminGuard(repo as unknown as Repository<RoleMembership>);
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
    // P3: partial mock fixture cast at the boundary; role.roleENUM=null tests the null-guard path
    repo.findOne.mockResolvedValue({ role: { roleENUM: null } } as unknown as RoleMembership);
    await expect(guard.canActivate(ctxFor({ sub: 'u1' }))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('returns true when user has platform-level PLATFORM_ADMIN role', async () => {
    // P3: use real RoleENUM member; cast partial fixture at the mock boundary
    repo.findOne.mockResolvedValue({ role: { roleENUM: RoleENUM.PLATFORM_ADMIN } } as unknown as RoleMembership);
    await expect(guard.canActivate(ctxFor({ sub: 'u1' }))).resolves.toBe(true);
  });

  it('returns true when user has platform-level SUPER_ADMIN role', async () => {
    repo.findOne.mockResolvedValue({ role: { roleENUM: RoleENUM.SUPER_ADMIN } } as unknown as RoleMembership);
    await expect(guard.canActivate(ctxFor({ sub: 'u1' }))).resolves.toBe(true);
  });

  it('only matches an ACTIVE platform RoleMembership (isActive:true in the where) (G14)', async () => {
    // A deactivated platform membership must not pass the guard. We assert the
    // lookup is filtered by isActive:true so a revoked admin row (which would be
    // isActive:false) is never returned by the query in the first place.
    repo.findOne.mockResolvedValue({ role: { roleENUM: RoleENUM.PLATFORM_ADMIN } } as unknown as RoleMembership);
    await guard.canActivate(ctxFor({ sub: 'u1' }));
    const findOneArg = repo.findOne.mock.calls[0][0];
    expect(findOneArg?.where).toMatchObject({ userId: 'u1', organizationId: IsNull(), isActive: true });
  });

  it('attaches platformRole to the request when it accepts', async () => {
    const req: { user: { sub: string }; platformRole?: string } = { user: { sub: 'u1' } };
    const ctx = { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
    repo.findOne.mockResolvedValue({ role: { roleENUM: RoleENUM.PLATFORM_ADMIN } } as unknown as RoleMembership);
    await guard.canActivate(ctx);
    expect(req.platformRole).toBe('PLATFORM_ADMIN');
  });
});
