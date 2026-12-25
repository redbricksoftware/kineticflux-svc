import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FlowSecretBinding, OrganizationVault, SecretAccessLog, SecretRef } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module.js';
import { DependencyGraphModule } from '../dependency-graph/dependencyGraph.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { SecretRefController } from './controllers/secretRef.controller.js';
import { SecretRefService } from './services/secretRef.service.js';
import { DEFAULT_VAULT_FETCH_TIMEOUT_MS, VaultClient } from './services/vault.client.js';
import { AppRoleTokenProvider, StaticTokenProvider, type VaultTokenProvider } from './services/vaultTokenProvider.js';
import { SecretAccessLogService } from './services/secretAccessLog.service.js';
import { SecretAccessLogPruneSchedule, SECRET_AUDIT_RETENTION_DAYS_TOKEN, secretAuditRetentionDays } from './services/secretAccessLogPrune.schedule.js';
// RES-X-4: OrgVaultUnsealService lives here (not orgVault.module.ts) so
// OrgVaultService (in OrgVaultModule, which already imports SecretRefsModule
// for VaultClient) AND SecretRefService (in this module) can both inject it
// without a circular module dependency — see the service's own docstring.
import { OrgVaultUnsealService } from '../orgVault/services/orgVaultUnseal.service.js';
import { KekRetirementService } from '../orgVault/services/kekRetirement.service.js';
import { VaultHandoverService } from '../orgVault/services/vaultHandover.service.js';
import { VaultLockService } from '../orgVault/services/vaultLock.service.js';
import { SecretValuePurgeService } from './services/secretValuePurge.service.js';

const VAULT_TOKEN_PROVIDER = 'VAULT_TOKEN_PROVIDER';
const VAULT_BASE_URL = 'VAULT_BASE_URL';
const VAULT_FETCH_TIMEOUT_MS = 'VAULT_FETCH_TIMEOUT_MS';

@Module({
  imports: [AuthModule, DependencyGraphModule, TypeOrmModule.forFeature([SecretRef, FlowSecretBinding, SecretAccessLog, OrganizationVault]), TypeOrmModule.forFeature([SecretRef, FlowSecretBinding, SecretAccessLog, OrganizationVault], 'read')],
  controllers: [SecretRefController],
  providers: [
    {
      provide: VAULT_BASE_URL,
      useFactory: () => process.env.VAULT_ADDR ?? 'http://127.0.0.1:8200',
    },
    {
      provide: VAULT_TOKEN_PROVIDER,
      // SVC-PERF-002 (second half): the AppRole LOGIN fetch gets the same
      // validated timeout budget as the data-plane VaultClient calls below —
      // `getToken()` runs `exchange()` inline on a cold cache, so an unbounded
      // login hang blocks the secret hot path exactly like an unbounded read did.
      inject: [VAULT_FETCH_TIMEOUT_MS],
      useFactory: (fetchTimeoutMs: number): VaultTokenProvider => {
        const method = (process.env.VAULT_AUTH_METHOD ?? 'token').toLowerCase();
        if (method === 'approle') {
          return new AppRoleTokenProvider({
            baseUrl: process.env.VAULT_ADDR ?? 'http://127.0.0.1:8200',
            roleId: process.env.VAULT_APPROLE_ROLE_ID ?? '',
            secretIdFile: process.env.VAULT_APPROLE_SECRET_ID_FILE ?? '',
            fetchTimeoutMs,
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
      useFactory: secretAuditRetentionDays,
    },
    {
      // SVC-PERF-002: bounds every VaultClient fetch (secret resolution is a
      // per-run hot path — an unbounded hang here becomes an svc-wide outage
      // during a Vault brownout). Validated so a typo fails loud at boot
      // rather than silently coercing to NaN (which would make AbortSignal.timeout
      // throw on every single Vault call).
      provide: VAULT_FETCH_TIMEOUT_MS,
      useFactory: (): number => {
        const raw = process.env.VAULT_FETCH_TIMEOUT_MS;
        if (raw === undefined || raw.trim() === '') return DEFAULT_VAULT_FETCH_TIMEOUT_MS;
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error(`FATAL: VAULT_FETCH_TIMEOUT_MS must be a positive number of milliseconds, got "${raw}".`);
        }
        return parsed;
      },
    },
    SecretAccessLogService,
    SecretAccessLogPruneSchedule,
    {
      provide: VaultClient,
      useFactory: (baseUrl: string, tokenProvider: VaultTokenProvider, accessLog: SecretAccessLogService, fetchTimeoutMs: number) =>
        new VaultClient({
          baseUrl,
          tokenProvider,
          recordAccess: (entry) => accessLog.record(entry),
          fetchTimeoutMs,
        }),
      inject: [VAULT_BASE_URL, VAULT_TOKEN_PROVIDER, SecretAccessLogService, VAULT_FETCH_TIMEOUT_MS],
    },
    SecretRefService,
    KFEventEmitterV2,
    OrgVaultUnsealService,
    VaultLockService,
    VaultHandoverService,
    SecretValuePurgeService,
    KekRetirementService,
  ],
  exports: [SecretRefService, VaultClient, OrgVaultUnsealService, VaultLockService, VaultHandoverService, SecretValuePurgeService, KekRetirementService],
})
export class SecretRefsModule {}
