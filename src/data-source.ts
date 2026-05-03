import { DataSource } from 'typeorm';
import { config as loadEnv } from 'dotenv';
import {
  Category,
  Flow,
  FlowRun,
  FlowSecretBinding,
  Organization,
  Permission,
  RefreshTokenSession,
  Role,
  RoleMembership,
  RolePermission,
  SecretAccessLog,
  SecretRef,
  Template,
  User,
} from '@integrationbuilder/shared-dto';
import { ComponentAIMetadata } from './component-ai-metadata/entities/component-ai-metadata.entity';

loadEnv();

export const AppDataSource = new DataSource({
  type: 'postgres',
  host: process.env.DB_HOST ?? 'localhost',
  port: Number(process.env.DB_PORT ?? 5432),
  username: process.env.DB_USER ?? 'postgres',
  password: process.env.DB_PASSWORD ?? 'postgres',
  database: process.env.DB_NAME ?? 'integrationbuilder',
  entities: [
    Category,
    ComponentAIMetadata,
    Flow,
    FlowRun,
    FlowSecretBinding,
    Organization,
    Permission,
    RefreshTokenSession,
    Role,
    RoleMembership,
    RolePermission,
    SecretAccessLog,
    SecretRef,
    Template,
    User,
  ],
  migrations: ['src/migrations/*.ts'],
  synchronize: false,
  logging: false,
});
