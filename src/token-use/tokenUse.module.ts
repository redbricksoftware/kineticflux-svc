import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module.js';
import { CostModule } from '../cost/cost.module.js';
import { TokenUseController } from './controllers/tokenUse.controller.js';
import { TokenUseCounted, TokenUseDay } from './entities/tokenUse.entity.js';
import { TokenUseService } from './services/tokenUse.service.js';

/** Counts the tokens of language models in svc's own database. Needs no token-svc. */
@Module({
  imports: [AuthModule, ConfigModule, CostModule, TypeOrmModule.forFeature([TokenUseCounted]), TypeOrmModule.forFeature([TokenUseDay], 'read')],
  controllers: [TokenUseController],
  providers: [TokenUseService],
  exports: [TokenUseService],
})
export class TokenUseModule {}
