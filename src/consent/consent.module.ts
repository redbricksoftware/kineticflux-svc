import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConsentAcknowledgement, ConsentNotice, RoleMembership } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module.js';

const FEATURE_ENTITIES = [ConsentNotice, ConsentAcknowledgement, RoleMembership];

@Module({
  imports: [TypeOrmModule.forFeature(FEATURE_ENTITIES), TypeOrmModule.forFeature(FEATURE_ENTITIES, 'read'), AuthModule],
  controllers: [],
  providers: [],
  exports: [],
})
export class ConsentModule {}
