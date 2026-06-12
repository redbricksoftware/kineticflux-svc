import { JwtService } from '@nestjs/jwt';
import { PermissionENUM, Permission, Role, RoleENUM, RoleMembership, RolePermission, User } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';

export interface BootstrappedUser {
  user: User;
  roleMembershipId: string;
  accessToken: string;
}

/**
 * Mints a user, a role membership in the given org, and an access-token JWT
 * carrying the org-scoped requested permissions. Returns the bootstrapped
 * artifacts so the test's cleanup can delete them.
 *
 * Pass `perms: []` to mint a user with NO permissions — useful for
 * 403 assertions.
 *
 * Pass `role` to use a specific role (defaults to ADMIN, which grants both
 * FLOW_READ and FLOW_EDIT — use OPERATOR for read-only tests).
 */
export async function bootstrapTestUser(ds: DataSource, organizationId: string, jwt: JwtService, perms: PermissionENUM[] = [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_READ], role: RoleENUM = RoleENUM.ADMIN): Promise<BootstrappedUser> {
  const userRepo = ds.getRepository(User);
  const roleRepo = ds.getRepository(Role);
  const permRepo = ds.getRepository(Permission);
  const rolePermRepo = ds.getRepository(RolePermission);
  const memRepo = ds.getRepository(RoleMembership);

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const user = await userRepo.save(
    userRepo.create({
      emailOrUserName: `e2e-user-${stamp}@e2e.test`,
      name: `e2e-user-${stamp}`,
      isAccountActive: true,
      tokenVersion: 1,
    }),
  );

  // RBAC seeder runs OnApplicationBootstrap so the role exists by the time
  // AppModule is up.
  const operator = await roleRepo.findOneOrFail({
    where: { roleENUM: role },
  });
  const membership = await memRepo.save(
    memRepo.create({
      userId: user.userId,
      organizationId,
      roleId: operator.roleId,
      isActive: true,
    }),
  );

  // Resolve permission rows for the JWT payload. Intersect requested perms
  // with what the Operator role actually grants.
  const allPerms = await permRepo.find();
  const permByEnum = new Map(allPerms.map((p) => [p.permissionENUM, p]));
  const grantedRolePerms = await rolePermRepo.find({
    where: { role: { roleId: operator.roleId } },
    relations: {
      permission: true,
    },
  });
  const grantedPermIds = new Set(grantedRolePerms.map((rp) => rp.permission?.permissionId).filter((id): id is string => !!id));
  const granted = perms.filter((p) => {
    const row = permByEnum.get(p);
    return row !== undefined && grantedPermIds.has(row.permissionId);
  });

  // JwtModule is registered without a default secret; pass it explicitly.
  // JWT_ACCESS_SECRET is set in test/setup-env-vars.ts (mirrors auth.module.ts).
  // The setup file guarantees this is populated before any suite boots — no
  // fallback literal here so a missing env fails loudly instead of signing
  // with a stale hardcoded secret that diverges from the app's AccessTokenGuard.
  const accessToken = jwt.sign(
    {
      sub: user.userId,
      username: user.emailOrUserName,
      tokenVersion: user.tokenVersion,
      userPermissions: [{ organizationId, permissions: granted }],
    },
    {
      secret: process.env.JWT_ACCESS_SECRET,
      expiresIn: '15m',
    },
  );

  return { user, roleMembershipId: membership.roleMembershipId, accessToken };
}

export async function deleteBootstrappedUser(ds: DataSource, b: BootstrappedUser): Promise<void> {
  if (b.roleMembershipId) {
    await ds.getRepository(RoleMembership).delete({ roleMembershipId: b.roleMembershipId });
  }
  await ds.getRepository(User).delete({ userId: b.user.userId });
}

/**
 * Creates a platform-scoped user (organizationId: null in JWT) with the
 * given permissions. Used to test admin endpoints that require PLATFORM_ADMIN
 * or PRO_SERVICE_QUOTE_ADMIN permissions.
 *
 * No RoleMembership row is created in the DB — the guard relies solely on
 * the JWT payload, so we can skip the FK-constrained membership insert for
 * platform-level test users. The returned `roleMembershipId` is an empty
 * string; `deleteBootstrappedUser` handles that gracefully (no-op delete).
 */
export async function bootstrapPlatformUser(ds: DataSource, jwt: JwtService, perms: PermissionENUM[]): Promise<BootstrappedUser> {
  const userRepo = ds.getRepository(User);

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const user = await userRepo.save(
    userRepo.create({
      emailOrUserName: `e2e-platform-${stamp}@e2e.test`,
      name: `e2e-platform-${stamp}`,
      isAccountActive: true,
      tokenVersion: 1,
    }),
  );

  // JWT carries organizationId: null so the permission evaluator treats this
  // as a platform-wide grant (applies to every org's routes + admin routes).
  const accessToken = jwt.sign(
    {
      sub: user.userId,
      username: user.emailOrUserName,
      tokenVersion: user.tokenVersion,
      userPermissions: [{ organizationId: null, permissions: perms }],
    },
    {
      secret: process.env.JWT_ACCESS_SECRET,
      expiresIn: '15m',
    },
  );

  return { user, roleMembershipId: '', accessToken };
}
