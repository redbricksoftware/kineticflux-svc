import { Module } from '@nestjs/common';
import { getDataSourceToken, TypeOrmModule } from '@nestjs/typeorm';
import { FlowSecretBinding, OrganizationVault, SecretAccessLog, SecretRef } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module.js';
import { DependencyGraphModule } from '../dependency-graph/dependencyGraph.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { SecretRefController } from './controllers/secretRef.controller.js';
import { SecretRefService } from './services/secretRef.service.js';
import { type RecordAccess, SecretStore } from './services/secretStore.js';
import { SecretStoreSession } from './services/secretStoreSession.js';
import { createBuiltinStore, createVaultClient } from './createSecretStore.js';
import { readMasterKey, secretStoreKind } from './secretStore.config.js';
import { SecretAccessLogService } from './services/secretAccessLog.service.js';
import { SecretAccessLogPruneSchedule, SECRET_AUDIT_RETENTION_DAYS_TOKEN, secretAuditRetentionDays } from './services/secretAccessLogPrune.schedule.js';
// RES-X-4: OrgVaultUnsealService lives here (not orgVault.module.ts) so
// OrgVaultService (in OrgVaultModule, which already imports SecretRefsModule
// for SecretStore) AND SecretRefService (in this module) can both inject it
// without a circular module dependency — see the service's own docstring.
import { OrgVaultUnsealService } from '../orgVault/services/orgVaultUnseal.service.js';
import { KekRetirementService } from '../orgVault/services/kekRetirement.service.js';
import { VaultHandoverService } from '../orgVault/services/vaultHandover.service.js';
import { VaultLockService } from '../orgVault/services/vaultLock.service.js';
import { SecretValuePurgeService } from './services/secretValuePurge.service.js';

@Module({
  imports: [AuthModule, DependencyGraphModule, TypeOrmModule.forFeature([SecretRef, FlowSecretBinding, SecretAccessLog, OrganizationVault]), TypeOrmModule.forFeature([SecretRef, FlowSecretBinding, SecretAccessLog, OrganizationVault], 'read')],
  controllers: [SecretRefController],
  providers: [
    {
      provide: SECRET_AUDIT_RETENTION_DAYS_TOKEN,
      useFactory: secretAuditRetentionDays,
    },
    SecretAccessLogService,
    SecretAccessLogPruneSchedule,
    {
      provide: SecretStoreSession,
      // After the application's own connection, which makes sure that the tables are there.
      inject: [getDataSourceToken()],
      useFactory: () => new SecretStoreSession(secretStoreKind() === 'builtin' ? { kind: 'builtin', masterKeyId: readMasterKey().id } : { kind: 'vault' }).open(),
    },
    {
      provide: SecretStore,
      // After the session, which has found that this is the store with the secrets.
      inject: [SecretAccessLogService, SecretStoreSession],
      useFactory: (accessLog: SecretAccessLogService): SecretStore | Promise<SecretStore> => {
        const recordAccess: RecordAccess = (entry) => accessLog.record(entry);
        return secretStoreKind() === 'builtin' ? createBuiltinStore(readMasterKey(), recordAccess) : createVaultClient(recordAccess);
      },
    },
    SecretRefService,
    KFEventEmitterV2,
    OrgVaultUnsealService,
    VaultLockService,
    VaultHandoverService,
    SecretValuePurgeService,
    KekRetirementService,
  ],
  exports: [SecretRefService, SecretStore, OrgVaultUnsealService, VaultLockService, VaultHandoverService, SecretValuePurgeService, KekRetirementService],
})
export class SecretRefsModule {}
