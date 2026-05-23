import { Module } from '@nestjs/common';
import { TokenSvcModule } from '../token-svc/token-svc.module';
import { BudgetGate } from './services/budgetGate.service';

@Module({
  imports: [TokenSvcModule],
  providers: [BudgetGate],
  exports: [BudgetGate],
})
export class BudgetModule {}
