import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConnectorOauthApp } from '@kineticflux/shared-dto';
import { SecretRefsModule } from '../secretRefs/secretRefs.module.js';
import { ConnectorAppConfigService } from './services/connectorAppConfig.service.js';
import { ConnectorOauthAppService } from './services/connectorOauthApp.service.js';

/**
 * Platform-scope OAuth-app credential store. This module owns the read side —
 * the boot-loaded snapshot cache that `connectorAppConfig.store.ts` serves to
 * the connector `envOr` chokepoint. `ConnectorOauthAppService` owns the write
 * side — the platform-admin CRUD whose mutations emit the `connector_app.*`
 * events that refresh that cache. The admin controller lands here too (Task 5).
 *
 * `SecretRefsModule` is imported for its exported `VaultClient`.
 */
@Module({
  imports: [TypeOrmModule.forFeature([ConnectorOauthApp]), TypeOrmModule.forFeature([ConnectorOauthApp], 'read'), SecretRefsModule],
  providers: [ConnectorAppConfigService, ConnectorOauthAppService],
  exports: [ConnectorAppConfigService, ConnectorOauthAppService],
})
export class ConnectorAppsModule {}
