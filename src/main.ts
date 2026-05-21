import { initTracing } from './tracing';

initTracing('kf-svc');

import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { KFLogger } from '@kineticflux/logger';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { getDataSourceToken } from '@nestjs/typeorm';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { DataSource } from 'typeorm';
import { AppModule } from './app.module';
import { GlobalExceptionFilter } from './exception.filter';
import { installMissingOrgFilterGuard } from './assist/guards/missing-org-filter.guard';
import { assertAuthProductionConfig } from './auth/services/authStartupAssertions';
import { assertPostgresVersion } from './db/assertPostgresVersion';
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
if (process.env.HEALTH_REDIS_URL && process.env.HEALTH_REDIS_URL !== process.env.REDIS_URL) {
  assertRedisNotPublic(process.env.HEALTH_REDIS_URL);
}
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
    bufferLogs: true,
  });
  app.useLogger(new KFLogger({ service: 'svc' }));
  // SECURITY (audit I1): when svc runs behind a reverse proxy / load balancer
  // in production, Express's default sees the LB's IP for every request. The
  // global ThrottlerGuard would then key its rate-limit on the LB IP and
  // either lump all clients into one bucket or starve them. `trust proxy`
  // tells Express to honor X-Forwarded-For. Default 1 hop; override via
  // TRUST_PROXY env (e.g. `2` for nested LBs, `false` to disable).
  const trustProxyRaw = process.env.TRUST_PROXY;
  if (process.env.NODE_ENV === 'production' && trustProxyRaw === undefined) {
    console.warn('[svc] WARNING: NODE_ENV=production but TRUST_PROXY is unset. Defaulting to 1 — set TRUST_PROXY explicitly to silence this warning.');
  }
  const trustProxy = trustProxyRaw === undefined ? 1 : trustProxyRaw === 'false' ? false : Number.isNaN(Number(trustProxyRaw)) ? trustProxyRaw : Number(trustProxyRaw);
  app.getHttpAdapter().getInstance().set('trust proxy', trustProxy);
  logVaultAuthMethod();
  // Dev-only: throw when tenant-scoped queries lack an organizationId predicate.
  // Wraps both DataSources (default writer + 'read' replica). Early-returns in
  // production for zero overhead.
  const dsDefault = app.get(DataSource);
  installMissingOrgFilterGuard(dsDefault);
  const dsRead = app.get<DataSource>(getDataSourceToken('read'));
  installMissingOrgFilterGuard(dsRead);
  // Refuse to boot if the connected Postgres is older than 18. uuidv7() is
  // a Postgres 18 builtin and our schema/migrations rely on it.
  await assertPostgresVersion(dsDefault);
  // SECURITY (audit C1): set HTTP security headers (X-Frame-Options,
  // X-Content-Type-Options, Strict-Transport-Security, Referrer-Policy,
  // and a restrictive CSP). The svc is a JSON API — no inline scripts,
  // no cross-origin iframe embedding. Configure CSP for an API server
  // (no script-src needed for actual page rendering since /api/docs
  // serves the only HTML and Swagger needs its own inline scripts).
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          defaultSrc: ["'self'"],
          // Swagger UI needs inline scripts and styles to render. Only
          // /api/docs serves HTML; everything else is JSON, where CSP
          // is moot but still defensive.
          scriptSrc: ["'self'", "'unsafe-inline'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:'],
          frameAncestors: ["'none'"],
          objectSrc: ["'none'"],
        },
      },
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );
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

  // Mount Swagger / OpenAPI 3 docs. Disabled in production unless
  // ENABLE_SWAGGER=true so staging deployments can opt in. Sits AFTER global
  // pipes/filters so the document reflects the actual validation in effect.
  // SECURITY (audit svc-M4): in production we require Basic-Auth on /api/docs
  // when ENABLE_SWAGGER=true. The OpenAPI document leaks DTO/route shapes;
  // staging may opt in via ENABLE_SWAGGER + SWAGGER_USERNAME/SWAGGER_PASSWORD.
  const swaggerEnabled = process.env.NODE_ENV !== 'production' || process.env.ENABLE_SWAGGER === 'true';
  if (swaggerEnabled) {
    if (process.env.NODE_ENV === 'production') {
      const swaggerUser = process.env.SWAGGER_USERNAME;
      const swaggerPass = process.env.SWAGGER_PASSWORD;
      if (!swaggerUser || !swaggerPass) {
        throw new Error('FATAL: ENABLE_SWAGGER=true in production requires SWAGGER_USERNAME and SWAGGER_PASSWORD to be set. Refusing to expose Swagger without auth.');
      }
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const basicAuth = require('express-basic-auth');
      app.use(
        '/api/docs',
        basicAuth({
          users: { [swaggerUser]: swaggerPass },
          challenge: true,
        }),
      );
    }
    const config = new DocumentBuilder()
      .setTitle('kineticflux svc')
      .setDescription(
        'REST API for the kineticflux iPaaS backend.\n\nAuth: paste the access token from POST /auth/login into the Bearer token field. The refresh-token flow uses the HttpOnly `kf_refresh` cookie which Swagger UI cannot set — call /auth/refresh_token from a tool that can (the web app or curl with -b).',
      )
      .setVersion(process.env.npm_package_version ?? '0.0.1')
      .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT', in: 'header' }, 'bearer')
      .addCookieAuth('kf_refresh', { type: 'apiKey', in: 'cookie', name: 'kf_refresh' }, 'kf_refresh')
      .addServer('/', 'this server')
      .build();
    const document = SwaggerModule.createDocument(app, config, { deepScanRoutes: true });
    SwaggerModule.setup('api/docs', app, document, {
      swaggerOptions: { withCredentials: true, persistAuthorization: true },
      jsonDocumentUrl: 'api/docs/openapi.json',
    });
  }

  await app.listen(process.env.PORT ?? 3000);
}
bootstrap();
