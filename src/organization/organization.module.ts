import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Organization, Role, RoleMembership, User } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { TokenSvcModule } from '../token-svc/token-svc.module';
import { PlatformModule } from '../platform/platform.module';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service';
import { MembershipController } from './controllers/membership.controller';
import { OrganizationController } from './controllers/organization.controller';
import { MembershipService } from './services/membership.service';
import { OrganizationService } from './services/organization.service';

const ENTITIES = [Organization, RoleMembership, Role, User];

@Module({
  imports: [AuthModule, TokenSvcModule, PlatformModule, TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read')],
  providers: [KFEventEmitterV2, OrganizationService, MembershipService],
  controllers: [OrganizationController, MembershipController],
  exports: [MembershipService, OrganizationService],
})
export class OrganizationModule {}
