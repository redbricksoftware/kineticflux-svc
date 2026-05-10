import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { OrganizationVault, OrgVaultRecoveryShare, SecretAccessLog, SecretRef } from '@kineticflux/shared-dto';
import { SecretRefsModule } from '../secretRefs/secretRefs.module';
import { OrgVaultService } from './services/orgVault.service';
import { KDerivedCacheService } from './services/kDerivedCache.service';
import { OrgVaultController } from './controllers/orgVault.controller';
import { InternalResolveSecretsController } from './controllers/internalResolveSecrets.controller';
// MigrationSweeperService will be added by Phase 9 — do NOT import here yet.

@Module({
  imports: [
    TypeOrmModule.forFeature([OrganizationVault, OrgVaultRecoveryShare, SecretRef, SecretAccessLog]),
    TypeOrmModule.forFeature([OrganizationVault, OrgVaultRecoveryShare, SecretRef, SecretAccessLog], 'read'),
    // Import SecretRefsModule so VaultClient (and its token-provider + access-log wiring) is available.
    SecretRefsModule,
  ],
  controllers: [OrgVaultController, InternalResolveSecretsController],
  providers: [OrgVaultService, KDerivedCacheService],
  exports: [OrgVaultService, KDerivedCacheService],
})
export class OrgVaultModule {}
