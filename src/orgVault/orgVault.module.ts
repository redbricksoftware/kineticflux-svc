import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FlowRun, OrganizationVault, OrgVaultRecoveryShare, SecretAccessLog, SecretRef } from '@kineticflux/shared-dto';
import { SecretRefsModule } from '../secretRefs/secretRefs.module.js';
import { OrgVaultService } from './services/orgVault.service.js';
import { VaultUnlockAttemptTrackerService } from './services/vaultUnlockAttemptTracker.service.js';
import { MigrationSweeperService } from './services/migrationSweeper.service.js';
import { VaultPolicyProvisionerService } from './services/vaultPolicyProvisioner.service.js';
import { OrgVaultReconcilerService } from './services/orgVaultReconciler.service.js';
import { VaultAutoUnsealerService } from './services/vaultAutoUnsealer.service.js';
import { OldSecretPathService } from './services/oldSecretPath.service.js';
import { VaultOperationService } from './services/vaultOperation.service.js';
import { VaultEventBusService } from './services/vaultEventBus.service.js';
import { OrgVaultController } from './controllers/orgVault.controller.js';
import { InternalResolveSecretsController } from './controllers/internalResolveSecrets.controller.js';
import { VaultEventsController } from './controllers/vaultEvents.controller.js';
import { AdminOrgVaultController } from './controllers/adminOrgVault.controller.js';

@Module({
  imports: [
    TypeOrmModule.forFeature([OrganizationVault, OrgVaultRecoveryShare, SecretRef, SecretAccessLog, FlowRun]),
    TypeOrmModule.forFeature([OrganizationVault, OrgVaultRecoveryShare, SecretRef, SecretAccessLog, FlowRun], 'read'),
    // Import SecretRefsModule so VaultClient (and its token-provider + access-log wiring) is available.
    SecretRefsModule,
  ],
  controllers: [OrgVaultController, InternalResolveSecretsController, VaultEventsController, AdminOrgVaultController],
  providers: [
    // VaultAutoUnsealerService FIRST in the array so onModuleInit fires before
    // VaultPolicyProvisionerService/OrgVaultReconcilerService bootstrap (both
    // need an unsealed Vault).
    VaultAutoUnsealerService,
    OrgVaultService,
    VaultUnlockAttemptTrackerService,
    MigrationSweeperService,
    VaultPolicyProvisionerService,
    OrgVaultReconcilerService,
    VaultEventBusService,
    VaultOperationService,
    OldSecretPathService,
  ],
  exports: [OrgVaultService, VaultEventBusService],
})
export class OrgVaultModule {}
