import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Permission, Role, RolePermission } from '@integrationbuilder/shared-dto';
import { PermissionController } from './controllers/permission.controller';
import { RoleController } from './controllers/role.controller';
import { PermissionsRESTGuard } from './guards/permissionsREST.guard';
import { RbacSeedService } from './seeds/rbacSeed.service';
import { RolesAndPermissionService } from './services/rolesAndPermission.service';

const ENTITIES = [Permission, Role, RolePermission];

@Module({
  imports: [TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read')],
  providers: [RolesAndPermissionService, RbacSeedService, PermissionsRESTGuard],
  exports: [RolesAndPermissionService, PermissionsRESTGuard],
  controllers: [RoleController, PermissionController],
})
export class AuthModule {}
