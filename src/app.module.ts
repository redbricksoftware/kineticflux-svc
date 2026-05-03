import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  Flow,
  FlowRun,
  FlowSecretBinding,
  Organization,
  Permission,
  RefreshTokenSession,
  Role,
  RoleMembership,
  RolePermission,
  SecretRef,
  User,
} from '@integrationbuilder/shared-dto';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuthModule } from './auth/auth.module';
import { FlowsModule } from './flows/flows.module';
import { OrganizationModule } from './organization/organization.module';
import { SecretRefsModule } from './secretRefs/secretRefs.module';
import { runLevel } from './shared/config/runLevel';

const ENTITIES = [Flow, FlowRun, FlowSecretBinding, Organization, Permission, RefreshTokenSession, Role, RoleMembership, RolePermission, SecretRef, User];

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    EventEmitterModule.forRoot(),
    TypeOrmModule.forRoot({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: process.env.DB_NAME ?? 'integrationbuilder',
      entities: ENTITIES,
      synchronize: runLevel === 'LOCAL',
      migrationsRun: runLevel !== 'LOCAL',
      migrations: [`${__dirname}/migrations/*{.ts,.js}`],
      logging: false,
    }),
    TypeOrmModule.forRoot({
      name: 'read',
      type: 'postgres',
      host: process.env.DB_READ_HOST ?? 'localhost',
      port: Number(process.env.DB_READ_PORT ?? 5432),
      username: process.env.DB_READ_USER ?? 'postgres',
      password: process.env.DB_READ_PASSWORD ?? 'postgres',
      database: process.env.DB_READ_NAME ?? 'integrationbuilder',
      entities: ENTITIES,
      synchronize: false,
      logging: false,
    }),
    AuthModule,
    FlowsModule,
    OrganizationModule,
    SecretRefsModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
