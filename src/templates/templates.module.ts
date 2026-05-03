import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Category, Flow, Template } from '@integrationbuilder/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { IBEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { OrgTemplateController } from './controllers/orgTemplate.controller';
import { PlatformTemplateController } from './controllers/platformTemplate.controller';
import { PlatformTemplateReadController } from './controllers/platformTemplateRead.controller';
import { TemplateService } from './services/template.service';
import { TemplateEventsController } from './eventControllers/template.events.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([Template, Category, Flow]),
    TypeOrmModule.forFeature([Template, Category, Flow], 'read'),
    AuthModule,
  ],
  controllers: [PlatformTemplateController, PlatformTemplateReadController, OrgTemplateController],
  providers: [TemplateService, IBEventEmitterV2, TemplateEventsController],
  exports: [TemplateService],
})
export class TemplatesModule {}
