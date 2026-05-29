import { Module } from '@nestjs/common';
import { TokenSvcModule } from '../token-svc/token-svc.module.js';
import { BudgetGate } from './services/budgetGate.service.js';

@Module({
  imports: [TokenSvcModule],
  providers: [BudgetGate],
  exports: [BudgetGate],
})
export class BudgetModule {}
