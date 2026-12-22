import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Organization, Role, RoleMembership, User } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module.js';
import { TokenSvcModule } from '../token-svc/token-svc.module.js';
import { PlatformModule } from '../platform/platform.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { MembershipController } from './controllers/membership.controller.js';
import { OrganizationController } from './controllers/organization.controller.js';
import { FirstOwnerService } from './services/firstOwner.service.js';
import { MembershipService } from './services/membership.service.js';
import { OrganizationService } from './services/organization.service.js';

const ENTITIES = [Organization, RoleMembership, Role, User];

@Module({
  imports: [AuthModule, TokenSvcModule, PlatformModule, TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read')],
  providers: [KFEventEmitterV2, OrganizationService, MembershipService, FirstOwnerService],
  controllers: [OrganizationController, MembershipController],
  exports: [MembershipService, OrganizationService],
})
export class OrganizationModule {}
