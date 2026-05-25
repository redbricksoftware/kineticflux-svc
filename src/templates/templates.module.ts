import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ScheduleModule } from '@nestjs/schedule';
import { Category, Flow, FlowRun, FlowVersion, Template } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { RunsModule } from '../runs/runs.module';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service';
import { OrgTemplateController } from './controllers/orgTemplate.controller';
import { PlatformTemplateController } from './controllers/platformTemplate.controller';
import { PlatformTemplateReadController } from './controllers/platformTemplateRead.controller';
import { TemplateTestRunController } from './controllers/templateTestRun.controller';
import { TemplateService } from './services/template.service';
import { TemplateTestRunService } from './services/templateTestRun.service';
import { TemplateEventsController } from './eventControllers/template.events.controller';

const ENTITIES = [Template, Category, Flow, FlowVersion, FlowRun];

@Module({
  imports: [TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read'), ScheduleModule.forRoot(), AuthModule, RunsModule],
  controllers: [PlatformTemplateController, PlatformTemplateReadController, OrgTemplateController, TemplateTestRunController],
  providers: [TemplateService, TemplateTestRunService, KFEventEmitterV2, TemplateEventsController],
  exports: [TemplateService, TemplateTestRunService],
})
export class TemplatesModule {}
