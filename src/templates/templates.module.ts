import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ScheduleModule } from '@nestjs/schedule';
import { Category, Flow, FlowRun, FlowVersion, Template, TemplateRating, TemplateReport } from '@kineticflux/shared-dto';
import { AssistConfigModule } from '../assist-config/assist-config.module.js';
import { AssistUsageModule } from '../assist/usage/assistUsage.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { BudgetModule } from '../budget/budget.module.js';
import { ComponentsModule } from '../components/components.module.js';
import { RunsModule } from '../runs/runs.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { CommunityTemplateAdminController } from './controllers/communityTemplateAdmin.controller.js';
import { CommunityTemplateController } from './controllers/communityTemplate.controller.js';
import { OrgTemplateController } from './controllers/orgTemplate.controller.js';
import { PlatformTemplateController } from './controllers/platformTemplate.controller.js';
import { PlatformTemplateReadController } from './controllers/platformTemplateRead.controller.js';
import { TemplateTestRunController } from './controllers/templateTestRun.controller.js';
import { CommunityTemplateLlmScreen } from './services/communityTemplateLlmScreen.service.js';
import { CommunityTemplateReviewService } from './services/communityTemplateReview.service.js';
import { CommunityTemplateScanService } from './services/communityTemplateScan.service.js';
import { CommunityTemplateService } from './services/communityTemplate.service.js';
import { TemplateRatingService } from './services/templateRating.service.js';
import { TemplateReportService } from './services/templateReport.service.js';
import { TemplateService } from './services/template.service.js';
import { TemplateTestRunService } from './services/templateTestRun.service.js';
import { TemplateEventsController } from './eventControllers/template.events.controller.js';

const ENTITIES = [Template, TemplateReport, TemplateRating, Category, Flow, FlowVersion, FlowRun];

@Module({
  // ComponentsModule exports COMPONENT_MANIFESTS_TOKEN — CommunityTemplateService
  // + TemplateService inject it to blank secret/connector fields at publish
  // (SVC-SEC-146). Same wiring pattern as flows.module.ts → FlowGraphValidator.
  //
  // BudgetModule (SVC-SEC-173): TemplateTestRunService runs the credit gate
  // itself, because it calls kickoffWithinTransaction directly and so bypasses
  // the gate that enqueue()/enqueuePartial() apply. RunsModule imports
  // BudgetModule but does not re-export BudgetGate, so it is imported here.
  //
  // AssistUsageModule (ASSIST-PLATFORM-COST-CENTER): CommunityTemplateLlmScreen
  // meters its moderation-screen spend through the same recorder every Assist
  // site uses. It CANNOT come from AssistModule — AssistModule imports THIS
  // module, so that edge would be a cycle. The recorder was extracted into its
  // own TokenSvcModule-only module for exactly this reason; see
  // ../assist/usage/assistUsage.module.ts.
  imports: [TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read'), ScheduleModule.forRoot(), AuthModule, RunsModule, BudgetModule, AssistConfigModule, ComponentsModule, AssistUsageModule],
  controllers: [PlatformTemplateController, PlatformTemplateReadController, OrgTemplateController, TemplateTestRunController, CommunityTemplateController, CommunityTemplateAdminController],
  providers: [
    TemplateService,
    TemplateTestRunService,
    KFEventEmitterV2,
    TemplateEventsController,
    CommunityTemplateLlmScreen,
    CommunityTemplateScanService,
    CommunityTemplateService,
    TemplateRatingService,
    TemplateReportService,
    CommunityTemplateReviewService,
  ],
  exports: [TemplateService, TemplateTestRunService],
})
export class TemplatesModule {}
