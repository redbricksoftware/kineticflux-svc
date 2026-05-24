import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FlowRun, OrganizationVault, OrgVaultRecoveryShare, SecretAccessLog, SecretRef } from '@kineticflux/shared-dto';
import { SecretRefsModule } from '../secretRefs/secretRefs.module';
import { OrgVaultService } from './services/orgVault.service';
import { MigrationSweeperService } from './services/migrationSweeper.service';
import { VaultPolicyProvisionerService } from './services/vaultPolicyProvisioner.service';
import { OrgVaultReconcilerService } from './services/orgVaultReconciler.service';
import { VaultAutoUnsealerService } from './services/vaultAutoUnsealer.service';
import { VaultEventBusService } from './services/vaultEventBus.service';
import { OrgVaultController } from './controllers/orgVault.controller';
import { InternalResolveSecretsController } from './controllers/internalResolveSecrets.controller';
import { VaultEventsController } from './controllers/vaultEvents.controller';
import { AdminOrgVaultController } from './controllers/adminOrgVault.controller';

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
    MigrationSweeperService,
    VaultPolicyProvisionerService,
    OrgVaultReconcilerService,
    VaultEventBusService,
  ],
  exports: [OrgVaultService, VaultEventBusService],
})
export class OrgVaultModule {}
