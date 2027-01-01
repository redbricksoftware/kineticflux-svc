import { Module, type OnApplicationBootstrap } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { DiscoveryModule } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Permission, RefreshTokenSession, Role, RoleMembership, RolePermission, User } from '@kineticflux/shared-dto';
import { MailModule } from '../mail/mail.module.js';
import { AdminUserController } from './controllers/adminUser.controller.js';
import { AuthController } from './controllers/auth.controller.js';
import { AccessTokenGuard } from './guards/accessToken.guard.js';
import { PermissionsRESTGuard } from './guards/permissionsREST.guard.js';
import { RefreshTokenGuard } from './guards/refreshToken.guard.js';
import { RbacSeedService } from './seeds/rbacSeed.service.js';
import { SuperAdminSeedService } from './seeds/superAdminSeed.service.js';
import { AdminUserService } from './services/adminUser.service.js';
import { AuthService, JWT_ACCESS_EXPIRES_IN_INJECT, JWT_REFRESH_EXPIRES_IN_INJECT, WEB_BASE_URL_INJECT } from './services/auth.service.js';
import { RolesAndPermissionService } from './services/rolesAndPermission.service.js';
import { SessionCleanupCronService } from './services/sessionCleanup.cron.service.js';
import { UserService } from './services/user.service.js';
import { AccessTokenStrategy, ACCESS_TOKEN_SECRET_INJECT } from './strategies/accessToken.strategy.js';
import { RefreshTokenStrategy, REFRESH_TOKEN_SECRET_INJECT } from './strategies/refreshToken.strategy.js';
import { AuthRouteAuditService } from './services/authRouteAudit.service.js';
import { assertJwtSecret } from './services/authStartupAssertions.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';

const ENTITIES = [Permission, RefreshTokenSession, Role, RoleMembership, RolePermission, User];

@Module({
  imports: [ConfigModule, DiscoveryModule, PassportModule, JwtModule.register({}), TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read'), MailModule],
  providers: [
    RolesAndPermissionService,
    UserService,
    AuthService,
    AdminUserService,
    SessionCleanupCronService,
    AccessTokenStrategy,
    RefreshTokenStrategy,
    AccessTokenGuard,
    RefreshTokenGuard,
    PermissionsRESTGuard,
    AuthRouteAuditService,
    RbacSeedService,
    SuperAdminSeedService,
    KFEventEmitterV2,
    {
      provide: ACCESS_TOKEN_SECRET_INJECT,
      inject: [ConfigService],
      useFactory: (config: ConfigService): string => {
        const resolved = config.get<string>('JWT_ACCESS_SECRET');
        // Validate the EXACT resolved value about to be injected (svc-auth-rbac-8):
        // in production-like envs a missing / insecure-default / too-short secret
        // throws here, so the value the strategies sign+verify with is provably
        // the one the boot assertion checked. No-op in dev (the fallback applies).
        assertJwtSecret('JWT_ACCESS_SECRET', resolved);
        return resolved ?? 'dev-access-secret';
      },
    },
    {
      provide: REFRESH_TOKEN_SECRET_INJECT,
      inject: [ConfigService],
      useFactory: (config: ConfigService): string => {
        const resolved = config.get<string>('JWT_REFRESH_SECRET');
        assertJwtSecret('JWT_REFRESH_SECRET', resolved);
        return resolved ?? 'dev-refresh-secret';
      },
    },
    {
      provide: JWT_ACCESS_EXPIRES_IN_INJECT,
      inject: [ConfigService],
      useFactory: (config: ConfigService): string => config.get<string>('JWT_ACCESS_EXPIRES_IN') ?? '15m',
    },
    {
      provide: JWT_REFRESH_EXPIRES_IN_INJECT,
      inject: [ConfigService],
      useFactory: (config: ConfigService): string => config.get<string>('JWT_REFRESH_EXPIRES_IN') ?? '30d',
    },
    {
      provide: WEB_BASE_URL_INJECT,
      inject: [ConfigService],
      useFactory: (config: ConfigService): string => config.get<string>('WEB_BASE_URL') ?? 'http://localhost:5173',
    },
  ],
  exports: [AuthService, RolesAndPermissionService, UserService, JwtModule, AccessTokenGuard, RefreshTokenGuard, PermissionsRESTGuard, ACCESS_TOKEN_SECRET_INJECT, WEB_BASE_URL_INJECT],
  controllers: [AuthController, AdminUserController],
})
export class AuthModule implements OnApplicationBootstrap {
  constructor(private readonly superAdmin: SuperAdminSeedService) {}

  /**
   * Nest runs the hooks of the providers side by side, and the one of the module after
   * them. On an empty database the roles must be there first, or the installation has no
   * administrator until the next start. (svc-018-03)
   */
  async onApplicationBootstrap(): Promise<void> {
    await this.superAdmin.seed();
  }
}
