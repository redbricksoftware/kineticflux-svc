import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { getDataSourceToken } from '@nestjs/typeorm';
import cookieParser from 'cookie-parser';
import { DataSource } from 'typeorm';
import { AppModule } from './app.module';
import { GlobalExceptionFilter } from './exception.filter';
import { installMissingOrgFilterGuard } from './assist/guards/missing-org-filter.guard';
import { assertAuthProductionConfig } from './auth/services/authStartupAssertions';
import { assertMailProductionConfig } from './mail/mailStartupAssertions';
import { assertVaultProductionConfig, logVaultAuthMethod } from './secretRefs/services/vaultStartupAssertions';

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
    throw new Error('FATAL: REDIS_URL appears to be publicly bound (hostname is 0.0.0.0 or *). Refusing to boot.');
  }
}

assertRedisNotPublic(process.env.REDIS_URL ?? 'redis://localhost:6379');
assertVaultProductionConfig();
assertAuthProductionConfig();
assertMailProductionConfig();

// Browser origins allowed to call this API. Comma-separated; in dev the
// default lets the Vite dev server in, in prod CORS_ALLOWED_ORIGINS must be
// set explicitly (refusing to default to a wildcard since credentials are on).
function resolveCorsOrigins(): string[] {
  const raw = process.env.CORS_ALLOWED_ORIGINS;
  if (raw)
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  if (process.env.NODE_ENV === 'production') {
    throw new Error('FATAL: CORS_ALLOWED_ORIGINS must be set in production (e.g. https://kineticflux.ai).');
  }
  return ['http://localhost:5173'];
}

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    logger: process.env.NODE_ENV === 'production' ? ['log', 'warn', 'error'] : ['log', 'warn', 'error', 'debug', 'verbose'],
  });
  logVaultAuthMethod();
  // Dev-only: throw when tenant-scoped queries lack an organizationId predicate.
  // Wraps both DataSources (default writer + 'read' replica). Early-returns in
  // production for zero overhead.
  const dsDefault = app.get(DataSource);
  installMissingOrgFilterGuard(dsDefault);
  const dsRead = app.get<DataSource>(getDataSourceToken('read'));
  installMissingOrgFilterGuard(dsRead);
  app.use(cookieParser());
  // Capture raw body for webhook ingress (HMAC verifies over bytes, not the
  // parsed JSON). The framework still parses JSON for other routes; this
  // verify hook just retains the original Buffer on `req.rawBody`.
  // 1MB is the per-trigger default cap; we set the parser limit slightly
  // higher and re-check inside the ingress service.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const express = require('express');
  app.use(
    express.json({
      limit: '2mb',
      verify: (req: { rawBody?: Buffer }, _res: unknown, buf: Buffer) => {
        req.rawBody = Buffer.from(buf);
      },
    }),
  );
  app.enableCors({
    origin: resolveCorsOrigins(),
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type'],
  });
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
