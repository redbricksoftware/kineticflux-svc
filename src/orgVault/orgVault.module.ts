import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FlowRun, OrganizationVault, OrgVaultRecoveryShare, SecretAccessLog, SecretRef } from '@kineticflux/shared-dto';
import { SecretRefsModule } from '../secretRefs/secretRefs.module';
import { OrgVaultService } from './services/orgVault.service';
import { KDerivedCacheService } from './services/kDerivedCache.service';
import { MigrationSweeperService } from './services/migrationSweeper.service';
import { OrgVaultController } from './controllers/orgVault.controller';
import { InternalResolveSecretsController } from './controllers/internalResolveSecrets.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([OrganizationVault, OrgVaultRecoveryShare, SecretRef, SecretAccessLog, FlowRun]),
    TypeOrmModule.forFeature([OrganizationVault, OrgVaultRecoveryShare, SecretRef, SecretAccessLog, FlowRun], 'read'),
    // Import SecretRefsModule so VaultClient (and its token-provider + access-log wiring) is available.
    SecretRefsModule,
  ],
  controllers: [OrgVaultController, InternalResolveSecretsController],
  providers: [OrgVaultService, KDerivedCacheService, MigrationSweeperService],
  exports: [OrgVaultService, KDerivedCacheService],
})
export class OrgVaultModule {}
