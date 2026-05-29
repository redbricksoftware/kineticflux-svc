import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { EvalSvcProxyController } from './eval-svc-proxy.controller.js';
import { EvalSvcProxyService } from './eval-svc-proxy.service.js';

@Module({
  imports: [AuthModule],
  controllers: [EvalSvcProxyController],
  providers: [EvalSvcProxyService],
})
export class EvalSvcModule {}
