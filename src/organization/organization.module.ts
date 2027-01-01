import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Organization, Role, RoleMembership, User } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module.js';
import { TokenSvcModule } from '../token-svc/token-svc.module.js';
import { MailModule } from '../mail/mail.module.js';
import { PlatformModule } from '../platform/platform.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { CloseAdministratorController } from './controllers/closeAdministrator.controller.js';
import { MembershipController } from './controllers/membership.controller.js';
import { OrganizationController } from './controllers/organization.controller.js';
import { OrganizationInvitationController } from './controllers/organizationInvitation.controller.js';
import { PublicInvitationController } from './controllers/publicInvitation.controller.js';
import { OrganizationInvitation } from './entities/organizationInvitation.entity.js';
import { CloseAdministratorService } from './services/closeAdministrator.service.js';
import { FirstOwnerService } from './services/firstOwner.service.js';
import { MembershipService } from './services/membership.service.js';
import { OrganizationInvitationService } from './services/organizationInvitation.service.js';
import { OrganizationService } from './services/organization.service.js';
import { OrganizationLimitService } from './services/organizationLimit.service.js';

const ENTITIES = [Organization, OrganizationInvitation, RoleMembership, Role, User];

@Module({
  imports: [AuthModule, MailModule, TokenSvcModule, PlatformModule, TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read')],
  providers: [KFEventEmitterV2, OrganizationService, OrganizationLimitService, MembershipService, FirstOwnerService, CloseAdministratorService, OrganizationInvitationService],
  controllers: [OrganizationController, MembershipController, CloseAdministratorController, OrganizationInvitationController, PublicInvitationController],
  exports: [MembershipService, OrganizationService],
})
export class OrganizationModule {}
