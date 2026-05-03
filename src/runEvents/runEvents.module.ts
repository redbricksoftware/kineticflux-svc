import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Redis } from 'ioredis';
import { FlowRun } from '@integrationbuilder/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { RunEventsController } from './controllers/runEvents.controller';
import { RunEventsService, IB_REDIS_CLIENT } from './services/runEvents.service';

@Module({
  imports: [
    AuthModule,
    TypeOrmModule.forFeature([FlowRun], 'read'),
  ],
  controllers: [RunEventsController],
  providers: [
    RunEventsService,
    {
      provide: IB_REDIS_CLIENT,
      useFactory: () => new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379'),
    },
  ],
})
export class RunEventsModule {}
