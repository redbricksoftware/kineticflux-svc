import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  Permission,
  RefreshTokenSession,
  Role,
  RoleMembership,
  RolePermission,
  User,
} from '@integrationbuilder/shared-dto';
import { MailModule } from '../mail/mail.module';
import { AdminUserController } from './controllers/adminUser.controller';
import { AuthController } from './controllers/auth.controller';
import { PermissionController } from './controllers/permission.controller';
import { RoleController } from './controllers/role.controller';
import { AccessTokenGuard } from './guards/accessToken.guard';
import { PermissionsRESTGuard } from './guards/permissionsREST.guard';
import { RefreshTokenGuard } from './guards/refreshToken.guard';
import { RbacSeedService } from './seeds/rbacSeed.service';
import { SuperAdminSeedService } from './seeds/superAdminSeed.service';
import { AdminUserService } from './services/adminUser.service';
import {
  AuthService,
  JWT_ACCESS_EXPIRES_IN_INJECT,
  JWT_REFRESH_EXPIRES_IN_INJECT,
  WEB_BASE_URL_INJECT,
} from './services/auth.service';
import { RolesAndPermissionService } from './services/rolesAndPermission.service';
import { SessionCleanupCronService } from './services/sessionCleanup.cron.service';
import { UserService } from './services/user.service';
import {
  AccessTokenStrategy,
  ACCESS_TOKEN_SECRET_INJECT,
} from './strategies/accessToken.strategy';
import {
  RefreshTokenStrategy,
  REFRESH_TOKEN_SECRET_INJECT,
} from './strategies/refreshToken.strategy';

const ENTITIES = [
  Permission,
  RefreshTokenSession,
  Role,
  RoleMembership,
  RolePermission,
  User,
];

@Module({
  imports: [
    ConfigModule,
    PassportModule,
    JwtModule.register({}),
    ScheduleModule.forRoot(),
    TypeOrmModule.forFeature(ENTITIES),
    TypeOrmModule.forFeature(ENTITIES, 'read'),
    MailModule,
  ],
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
    RbacSeedService,
    SuperAdminSeedService,
    {
      provide: ACCESS_TOKEN_SECRET_INJECT,
      inject: [ConfigService],
      useFactory: (config: ConfigService): string =>
        config.get<string>('ACCESS_TOKEN_SECRET') ?? 'dev-access-secret',
    },
    {
      provide: REFRESH_TOKEN_SECRET_INJECT,
      inject: [ConfigService],
      useFactory: (config: ConfigService): string =>
        config.get<string>('REFRESH_TOKEN_SECRET') ?? 'dev-refresh-secret',
    },
    {
      provide: JWT_ACCESS_EXPIRES_IN_INJECT,
      inject: [ConfigService],
      useFactory: (config: ConfigService): string =>
        config.get<string>('JWT_ACCESS_EXPIRES_IN') ?? '15m',
    },
    {
      provide: JWT_REFRESH_EXPIRES_IN_INJECT,
      inject: [ConfigService],
      useFactory: (config: ConfigService): string =>
        config.get<string>('JWT_REFRESH_EXPIRES_IN') ?? '30d',
    },
    {
      provide: WEB_BASE_URL_INJECT,
      inject: [ConfigService],
      useFactory: (config: ConfigService): string =>
        config.get<string>('WEB_BASE_URL') ?? 'http://localhost:5173',
    },
  ],
  exports: [
    RolesAndPermissionService,
    UserService,
    JwtModule,
    AccessTokenGuard,
    RefreshTokenGuard,
    PermissionsRESTGuard,
  ],
  controllers: [
    AuthController,
    AdminUserController,
    RoleController,
    PermissionController,
  ],
})
export class AuthModule {}
