import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { TokenSvcModule } from '../token-svc/token-svc.module.js';
import { BudgetGate } from './services/budgetGate.service.js';
import { CreditHoldHeartbeat } from './services/creditHoldHeartbeat.service.js';
import { InternalBudgetController } from './controllers/internalBudget.controller.js';

@Module({
  // BOTH connections: InternalBudgetController's bootstrap lookup reads the
  // replica and falls back to the PRIMARY on a miss (RES-SVC-12r), so the
  // default-connection FlowRun repo has to be registered here too. Registering
  // only 'read' made Nest unable to resolve the controller, which fails the
  // WHOLE AppModule — not just this route.
  imports: [TokenSvcModule, TypeOrmModule.forFeature([FlowRun]), TypeOrmModule.forFeature([FlowRun], 'read')],
  controllers: [InternalBudgetController],
  providers: [BudgetGate, CreditHoldHeartbeat],
  exports: [BudgetGate, CreditHoldHeartbeat],
})
export class BudgetModule {}
