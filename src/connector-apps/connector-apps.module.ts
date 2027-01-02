import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConnectorOauthApp } from '@kineticflux/shared-dto';
import { SecretRefsModule } from '../secretRefs/secretRefs.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { ConnectorOauthAppController } from './controllers/connectorOauthApp.controller.js';
import { ConnectorAppConfigService } from './services/connectorAppConfig.service.js';
import { ConnectorOauthAppService } from './services/connectorOauthApp.service.js';

/**
 * Platform-scope OAuth-app credential store. This module owns the read side —
 * the boot-loaded snapshot cache that `connectorAppConfig.store.ts` serves to
 * the connector `envOr` chokepoint. `ConnectorOauthAppService` owns the write
 * side — the platform-admin CRUD whose mutations emit the `connector_app.*`
 * events that refresh that cache. `ConnectorOauthAppController` exposes that
 * write side at `/admin/connector-apps`.
 *
 * `SecretRefsModule` is imported for its exported `SecretStore`. `KFEventEmitterV2`
 * is provided LOCALLY (the same way `AssistConfigModule` does it): it is a plain
 * `@Injectable` wrapper over the global `EventEmitter2`, and no module exports
 * it — `SecretRefsModule` lists it in `providers` but not in `exports`, so
 * relying on that import would fail to resolve at boot.
 */
@Module({
  imports: [TypeOrmModule.forFeature([ConnectorOauthApp]), TypeOrmModule.forFeature([ConnectorOauthApp], 'read'), SecretRefsModule],
  controllers: [ConnectorOauthAppController],
  providers: [ConnectorAppConfigService, ConnectorOauthAppService, KFEventEmitterV2],
  exports: [ConnectorAppConfigService, ConnectorOauthAppService],
})
export class ConnectorAppsModule {}
