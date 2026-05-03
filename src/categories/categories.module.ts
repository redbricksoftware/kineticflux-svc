import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Category } from '@integrationbuilder/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { IBEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { CategoryController } from './controllers/category.controller';
import { CategoryReadController } from './controllers/category-read.controller';
import { CategoryService } from './services/category.service';
import { CategoryEventsController } from './eventControllers/category.events.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([Category]),
    TypeOrmModule.forFeature([Category], 'read'),
    AuthModule,
  ],
  controllers: [CategoryController, CategoryReadController],
  providers: [CategoryService, IBEventEmitterV2, CategoryEventsController],
  exports: [CategoryService],
})
export class CategoriesModule {}
