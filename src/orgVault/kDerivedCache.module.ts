import { Global, Module } from '@nestjs/common';
import { KDerivedCacheService } from './services/kDerivedCache.service.js';

@Global()
@Module({
  providers: [KDerivedCacheService],
  exports: [KDerivedCacheService],
})
export class KDerivedCacheModule {}
