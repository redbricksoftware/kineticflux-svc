import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { DiscoveryModule } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ScheduleModule } from '@nestjs/schedule';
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
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';

const ENTITIES = [Permission, RefreshTokenSession, Role, RoleMembership, RolePermission, User];

@Module({
  imports: [ConfigModule, DiscoveryModule, PassportModule, JwtModule.register({}), ScheduleModule.forRoot(), TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read'), MailModule],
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
      useFactory: (config: ConfigService): string => config.get<string>('JWT_ACCESS_SECRET') ?? 'dev-access-secret',
    },
    {
      provide: REFRESH_TOKEN_SECRET_INJECT,
      inject: [ConfigService],
      useFactory: (config: ConfigService): string => config.get<string>('JWT_REFRESH_SECRET') ?? 'dev-refresh-secret',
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
  exports: [RolesAndPermissionService, UserService, JwtModule, AccessTokenGuard, RefreshTokenGuard, PermissionsRESTGuard, ACCESS_TOKEN_SECRET_INJECT],
  controllers: [AuthController, AdminUserController],
})
export class AuthModule {}
