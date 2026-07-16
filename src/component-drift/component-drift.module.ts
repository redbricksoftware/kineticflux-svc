import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FlowVersion } from '@kineticflux/shared-dto/runs/flowVersion.entity';
import { Flow } from '@kineticflux/shared-dto/runs/flow.entity';
import { AuthModule } from '../auth/auth.module.js';
import { ComponentsModule } from '../components/components.module.js';
import { ComponentDriftController } from './controllers/component-drift.controller.js';
import { ComponentDriftService } from './services/component-drift.service.js';
import { FlowDriftSummaryController } from './controllers/flow-drift-summary.controller.js';
import { FlowDriftSummaryService } from './services/flow-drift-summary.service.js';

@Module({
  imports: [AuthModule, ComponentsModule, TypeOrmModule.forFeature([FlowVersion, Flow]), TypeOrmModule.forFeature([FlowVersion, Flow], 'read')],
  controllers: [ComponentDriftController, FlowDriftSummaryController],
  providers: [ComponentDriftService, FlowDriftSummaryService],
  exports: [ComponentDriftService],
})
export class ComponentDriftModule {}
