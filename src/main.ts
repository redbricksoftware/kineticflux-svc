import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { GlobalExceptionFilter } from './exception.filter';
import {
  assertVaultProductionConfig,
  logVaultAuthMethod,
} from './secretRefs/services/vaultStartupAssertions';

/**
 * Refuse to boot in production if REDIS_URL appears to be publicly bound.
 * This is a defensive sanity check — the deeper deployment-level concern
 * (is the Redis instance reachable from the public internet?) is documented
 * in meta/processes/conventions/security.md.
 */
function assertRedisNotPublic(redisUrl: string): void {
  if (process.env.NODE_ENV !== 'production') return;
  const url = new URL(redisUrl);
  if (url.hostname === '0.0.0.0' || url.hostname === '*') {
    throw new Error(
      'FATAL: REDIS_URL appears to be publicly bound (hostname is 0.0.0.0 or *). Refusing to boot.',
    );
  }
}

assertRedisNotPublic(process.env.REDIS_URL ?? 'redis://localhost:6379');
assertVaultProductionConfig();

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  logVaultAuthMethod();
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new GlobalExceptionFilter());
  await app.listen(process.env.PORT ?? 3000);
}
bootstrap();
