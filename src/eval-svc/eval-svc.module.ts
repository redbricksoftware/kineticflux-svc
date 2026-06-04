import { Module } from '@nestjs/common';
import { Redis } from 'ioredis';
import { AuthModule } from '../auth/auth.module.js';
import { EvalSvcProxyController } from './eval-svc-proxy.controller.js';
import { EvalSvcProxyService } from './eval-svc-proxy.service.js';
import { EVAL_SVC_REDIS_CLIENT } from './eval-svc.constants.js';

@Module({
  imports: [AuthModule],
  controllers: [EvalSvcProxyController],
  providers: [
    EvalSvcProxyService,
    {
      // ASMISC-6: dedicated Redis client for the distributed SSE connection
      // counter (INCR/DECR on a single global key). Mirrors the run-events
      // single-Redis fallback chain so single-Redis deployments work out of the
      // box; factory-provided Redis clients follow the same no-explicit-close
      // convention as runEvents.module (process exit closes the socket).
      provide: EVAL_SVC_REDIS_CLIENT,
      useFactory: () => new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', { maxRetriesPerRequest: null }),
    },
  ],
})
export class EvalSvcModule {}
