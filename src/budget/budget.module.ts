import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { TokenSvcModule } from '../token-svc/token-svc.module.js';
import { BudgetGate } from './services/budgetGate.service.js';
import { CreditHoldHeartbeat } from './services/creditHoldHeartbeat.service.js';
import { InternalBudgetController } from './controllers/internalBudget.controller.js';

@Module({
  imports: [TokenSvcModule, TypeOrmModule.forFeature([FlowRun], 'read')],
  controllers: [InternalBudgetController],
  providers: [BudgetGate, CreditHoldHeartbeat],
  exports: [BudgetGate, CreditHoldHeartbeat],
})
export class BudgetModule {}
