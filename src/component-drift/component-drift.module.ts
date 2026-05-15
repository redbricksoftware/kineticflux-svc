import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FlowVersion } from '@kineticflux/shared-dto/dist/runs/flowVersion.entity';
import { Flow } from '@kineticflux/shared-dto/dist/runs/flow.entity';
import { AuthModule } from '../auth/auth.module';
import { ComponentsModule } from '../components/components.module';
import { ComponentDriftController } from './controllers/component-drift.controller';
import { ComponentDriftService } from './services/component-drift.service';

@Module({
  imports: [
    AuthModule,
    ComponentsModule,
    TypeOrmModule.forFeature([FlowVersion, Flow]),
    TypeOrmModule.forFeature([FlowVersion, Flow], 'read'),
  ],
  controllers: [ComponentDriftController],
  providers: [ComponentDriftService],
  exports: [ComponentDriftService],
})
export class ComponentDriftModule {}
