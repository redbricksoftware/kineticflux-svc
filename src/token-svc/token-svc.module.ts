import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { KFEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';

@Module({
  imports: [AuthModule],
  controllers: [],
  providers: [KFEventEmitterV2],
  exports: [],
})
export class TokenSvcModule {}
