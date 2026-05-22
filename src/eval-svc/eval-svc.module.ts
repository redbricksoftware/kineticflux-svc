import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { EvalSvcProxyController } from './eval-svc-proxy.controller';
import { EvalSvcProxyService } from './eval-svc-proxy.service';

@Module({
  imports: [AuthModule],
  controllers: [EvalSvcProxyController],
  providers: [EvalSvcProxyService],
})
export class EvalSvcModule {}
