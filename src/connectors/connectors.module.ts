import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Connector, ConnectorInstance, ConnectorInstanceUsage, FlowVersion, SecretRef } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { SecretRefsModule } from '../secretRefs/secretRefs.module';
import { KFEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { ConnectorCatalogController } from './controllers/connectorCatalog.controller';
import { ConnectorInstanceController } from './controllers/connectorInstance.controller';
import { ConnectorInstanceInternalController } from './internal/connectorInstanceInternal.controller';
import { ConnectorCatalogService } from './services/connectorCatalog.service';
import { ConnectorInstanceService } from './services/connectorInstance.service';
import { ConnectorInstanceInternalService } from './internal/connectorInstanceInternal.service';
import { ConnectorSeedService } from './services/connectorSeed.service';

const ENTITIES = [Connector, ConnectorInstance, ConnectorInstanceUsage, FlowVersion, SecretRef];

@Module({
  imports: [AuthModule, SecretRefsModule, TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read')],
  controllers: [ConnectorCatalogController, ConnectorInstanceController, ConnectorInstanceInternalController],
  providers: [ConnectorCatalogService, ConnectorInstanceService, ConnectorSeedService, ConnectorInstanceInternalService, KFEventEmitterV2],
  exports: [ConnectorCatalogService, ConnectorInstanceService, ConnectorInstanceInternalService],
})
export class ConnectorsModule {}
