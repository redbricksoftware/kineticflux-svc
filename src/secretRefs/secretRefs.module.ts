import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FlowSecretBinding, OrganizationVault, SecretAccessLog, SecretRef } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { KFEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { SecretRefController } from './controllers/secretRef.controller';
import { SecretRefService } from './services/secretRef.service';
import { VaultClient } from './services/vault.client';
import { AppRoleTokenProvider, StaticTokenProvider, type VaultTokenProvider } from './services/vaultTokenProvider';
import { SecretAccessLogService } from './services/secretAccessLog.service';
import { SecretAccessLogPruneSchedule, SECRET_AUDIT_RETENTION_DAYS_TOKEN } from './services/secretAccessLogPrune.schedule';
import { KDerivedCacheService } from '../orgVault/services/kDerivedCache.service';

const VAULT_TOKEN_PROVIDER = 'VAULT_TOKEN_PROVIDER';
const VAULT_BASE_URL = 'VAULT_BASE_URL';

@Module({
  imports: [
    AuthModule,
    TypeOrmModule.forFeature([SecretRef, FlowSecretBinding, SecretAccessLog, OrganizationVault]),
    TypeOrmModule.forFeature([SecretRef, FlowSecretBinding, SecretAccessLog, OrganizationVault], 'read'),
  ],
  controllers: [SecretRefController],
  providers: [
    {
      provide: VAULT_BASE_URL,
      useFactory: () => process.env.VAULT_ADDR ?? 'http://127.0.0.1:8200',
    },
    {
      provide: VAULT_TOKEN_PROVIDER,
      useFactory: (): VaultTokenProvider => {
        const method = (process.env.VAULT_AUTH_METHOD ?? 'token').toLowerCase();
        if (method === 'approle') {
          return new AppRoleTokenProvider({
            baseUrl: process.env.VAULT_ADDR ?? 'http://127.0.0.1:8200',
            roleId: process.env.VAULT_APPROLE_ROLE_ID ?? '',
            secretIdFile: process.env.VAULT_APPROLE_SECRET_ID_FILE ?? '',
          });
        }
        const token = process.env.VAULT_TOKEN ?? '';
        // In dev/test environments, provide a fallback token so the provider
        // doesn't throw on empty string when VAULT_TOKEN is not set.
        return new StaticTokenProvider(token || 'dev-placeholder-token');
      },
    },
    {
      provide: SECRET_AUDIT_RETENTION_DAYS_TOKEN,
      useFactory: () => Number(process.env.SECRET_AUDIT_RETENTION_DAYS ?? 365),
    },
    SecretAccessLogService,
    SecretAccessLogPruneSchedule,
    {
      provide: VaultClient,
      useFactory: (baseUrl: string, tokenProvider: VaultTokenProvider, accessLog: SecretAccessLogService) =>
        new VaultClient({
          baseUrl,
          tokenProvider,
          recordAccess: (entry) => accessLog.record(entry),
        }),
      inject: [VAULT_BASE_URL, VAULT_TOKEN_PROVIDER, SecretAccessLogService],
    },
    SecretRefService,
    KFEventEmitterV2,
    // KDerivedCacheService is also provided by OrgVaultModule. Registering it
    // here as well avoids a circular module dependency (OrgVaultModule already
    // imports SecretRefsModule for VaultClient; if SecretRefsModule imported
    // OrgVaultModule it would be circular). The service is stateless at the
    // module level — it is pure in-memory — so dual-registration is safe.
    KDerivedCacheService,
  ],
  exports: [SecretRefService, VaultClient],
})
export class SecretRefsModule {}
