import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FlowSecretBinding, SecretRef } from '@integrationbuilder/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { IBEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { SecretRefController } from './controllers/secretRef.controller';
import { SecretRefService } from './services/secretRef.service';
import { VaultClient } from './services/vault.client';

@Module({
  imports: [
    AuthModule,
    TypeOrmModule.forFeature([SecretRef, FlowSecretBinding]),
    TypeOrmModule.forFeature([SecretRef, FlowSecretBinding], 'read'),
  ],
  controllers: [SecretRefController],
  providers: [SecretRefService, VaultClient, IBEventEmitterV2],
  exports: [SecretRefService, VaultClient],
})
export class SecretRefsModule {}
