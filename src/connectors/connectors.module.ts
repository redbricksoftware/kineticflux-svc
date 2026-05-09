import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Connector, ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { KFEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { ConnectorCatalogController } from './controllers/connectorCatalog.controller';
import { ConnectorInstanceController } from './controllers/connectorInstance.controller';
import { ConnectorCatalogService } from './services/connectorCatalog.service';
import { ConnectorInstanceService } from './services/connectorInstance.service';
import { ConnectorSeedService } from './services/connectorSeed.service';

const ENTITIES = [Connector, ConnectorInstance, SecretRef];

@Module({
  imports: [
    AuthModule,
    TypeOrmModule.forFeature(ENTITIES),
    TypeOrmModule.forFeature(ENTITIES, 'read'),
  ],
  controllers: [ConnectorCatalogController, ConnectorInstanceController],
  providers: [ConnectorCatalogService, ConnectorInstanceService, ConnectorSeedService, KFEventEmitterV2],
  exports: [ConnectorCatalogService, ConnectorInstanceService],
})
export class ConnectorsModule {}
