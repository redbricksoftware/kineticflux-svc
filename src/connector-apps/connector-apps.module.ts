import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConnectorOauthApp } from '@kineticflux/shared-dto';
import { SecretRefsModule } from '../secretRefs/secretRefs.module.js';
import { ConnectorAppConfigService } from './services/connectorAppConfig.service.js';

/**
 * Platform-scope OAuth-app credential store. This module owns the read side —
 * the boot-loaded snapshot cache that `connectorAppConfig.store.ts` serves to
 * the connector `envOr` chokepoint. The admin CRUD controller/service land here
 * too (Tasks 4-5).
 *
 * `SecretRefsModule` is imported for its exported `VaultClient`.
 */
@Module({
  imports: [TypeOrmModule.forFeature([ConnectorOauthApp]), TypeOrmModule.forFeature([ConnectorOauthApp], 'read'), SecretRefsModule],
  providers: [ConnectorAppConfigService],
  exports: [ConnectorAppConfigService],
})
export class ConnectorAppsModule {}
