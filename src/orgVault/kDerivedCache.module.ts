import { Global, Module } from '@nestjs/common';
import { KDerivedCacheService } from './services/kDerivedCache.service.js';
import { ResolvedSecretCacheService } from './services/resolvedSecretCache.service.js';

@Global()
@Module({
  // Both caches hold live key material in this process's heap and share one
  // teardown; keeping them in the same @Global module means a consumer can never
  // get one without the other.
  providers: [KDerivedCacheService, ResolvedSecretCacheService],
  exports: [KDerivedCacheService, ResolvedSecretCacheService],
})
export class KDerivedCacheModule {}
