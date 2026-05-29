import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Category } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { CategoryController } from './controllers/category.controller.js';
import { CategoryReadController } from './controllers/category-read.controller.js';
import { CategoryService } from './services/category.service.js';
import { CategoryEventsController } from './eventControllers/category.events.controller.js';

@Module({
  imports: [TypeOrmModule.forFeature([Category]), TypeOrmModule.forFeature([Category], 'read'), AuthModule],
  controllers: [CategoryController, CategoryReadController],
  providers: [CategoryService, KFEventEmitterV2, CategoryEventsController],
  exports: [CategoryService],
})
export class CategoriesModule {}
