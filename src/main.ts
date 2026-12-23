// OTEL tracing is initialized by src/instrument.ts, loaded via
// `node --import ./dist/instrument.js` (see package.json). Under native ESM the
// old in-file `initTracing()` call would run after all imports are hoisted and
// evaluated — too late to instrument the libraries main.ts pulls in.
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { KFLogger } from '@kineticflux/logger';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { getDataSourceToken } from '@nestjs/typeorm';
import cookieParser from 'cookie-parser';
import type express from 'express';
import basicAuth from 'express-basic-auth';
import helmet from 'helmet';
import { DataSource } from 'typeorm';
import { AppModule } from './app.module.js';
import { GlobalExceptionFilter } from './exception.filter.js';
import { adpNotReachedMiddleware } from './connectors/internal/adpReached.js';
import { buildGlobalHelmetOptions, CORS_ALLOWED_HEADERS, CORS_EXPOSED_HEADERS, isSwaggerEnabled, mountBodyParsers, oauthCallbackCspMiddleware, swaggerRequiresAuth, resolveTrustProxy } from './httpHardening.js';
import { installMissingOrgFilterGuard } from './assist/guards/missing-org-filter.guard.js';
import { assertAuthProductionConfig } from './auth/services/authStartupAssertions.js';
import { assertPostgresVersion } from './db/assertPostgresVersion.js';
import { assertDbProductionConfig } from './db/dbStartupAssertions.js';
import { assertMailProductionConfig } from './mail/mailStartupAssertions.js';
import { assertOauthProductionConfig } from './oauth/oauth.config.js';
import { mountOauth } from './oauth/express/mountOauth.js';
import { isProductionLike } from '@kineticflux/shared-dto/env/isProductionLike';
import { assertVaultProductionConfig, logVaultAuthMethod } from './secretRefs/services/vaultStartupAssertions.js';
import { installProcessGuards } from './process-guards.js';
import { assertRecognizedNodeEnv } from './shared/config/assertRecognizedNodeEnv.js';
import { describePoolBudget } from './shared/config/dbPoolConfig.js';
import { assertRedisNotPublic } from './shared/redisStartupAssertions.js';

// SVC-SEC-133: NODE_ENV must be one of the four recognized values BEFORE any
// other assertion runs — every one of them derives its posture from it.
//
// This REPLACES a warning that was actively misleading: it told the operator an
// unset NODE_ENV "enables every production/staging startup assertion below",
// which was true only for the isDeployedEnv()-gated Vault/SSRF controls and
// FALSE for everything gated on isProductionLike() — auth, OAuth, CORS,
// trust-proxy and Swagger all silently went the OTHER way and disabled
// themselves (see assertRecognizedNodeEnv's doc comment for what that costs;
// the headline is a committed-literal MCP OAuth signing secret).
//
// Placed at module top level, before the assertions below, for the same reason
// the old warn was: these run during module evaluation and can throw before
// bootstrap() is ever invoked, so a check inside bootstrap() would never fire.
// `.env` is already applied by now — importing app.module.js above evaluates
// ConfigModule.forRoot(), which assigns it into process.env synchronously — so
// local dev (NODE_ENV=development on line 1 of .env) is unaffected.
assertRecognizedNodeEnv();

assertRedisNotPublic();
assertVaultProductionConfig();
assertAuthProductionConfig();
assertMailProductionConfig();
assertDbProductionConfig();
assertOauthProductionConfig();

// Browser origins allowed to call this API. Comma-separated; in dev the
// default lets the Vite dev server in, in production/staging
// CORS_ALLOWED_ORIGINS must be set explicitly (refusing to default to a
// wildcard since credentials are on).
// SECURITY (XC-jwt-cors-cookies-F2): gated on isProductionLike() so staging
// enforces the same CORS controls as production.
function resolveCorsOrigins(): string[] {
  const raw = process.env.CORS_ALLOWED_ORIGINS;
  if (raw)
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  if (isProductionLike()) {
    throw new Error('FATAL: CORS_ALLOWED_ORIGINS must be set in production/staging (e.g. https://kineticflux.ai).');
  }
  return ['http://localhost:5173'];
}

// Drops the values that an error of the database or of Redis carries (svc-1012-01).
const logger = new KFLogger({ service: 'svc' });

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    // Nest prints what fails in here by itself, and ends the process.
    logger,
    // X1: disable Nest's built-in body parser entirely. The ONLY body parsers
    // are the app's own split-limit ones of mountBodyParsers(), mounted below
    // (a wide 2mb webhook-ingress parser + a 1mb global parser), both of which
    // install the verify hook that keeps `req.rawBody`. Nest's default 100kb parser
    // would otherwise run first and consume the stream WITHOUT the verify hook,
    // leaving `req.rawBody` undefined for any payload it handled — silently
    // breaking webhook HMAC verification. Making ours the only parsers removes
    // that fragile coexistence.
    bodyParser: false,
  });
  // SECURITY (audit I1): when svc runs behind a reverse proxy / load balancer
  // in production, Express's default sees the LB's IP for every request. The
  // global ThrottlerGuard would then key its rate-limit on the LB IP and
  // either lump all clients into one bucket or starve them. `trust proxy`
  // tells Express to honor X-Forwarded-For. Default 1 hop; override via
  // TRUST_PROXY env (e.g. `2` for nested LBs, `false` to disable).
  // FAIL-CLOSED (audit X1): in production an unset TRUST_PROXY is a security
  // misconfiguration — the ThrottlerGuard would key its rate-limit on the LB's
  // IP for every request, so silently defaulting to 1 hop could be wrong for
  // nested-LB topologies and mask the misconfig. Refuse to boot instead. In dev
  // the value stays undefined and resolveTrustProxy() defaults to 1 hop.
  const trustProxyRaw = process.env.TRUST_PROXY;
  // SECURITY (XC-jwt-cors-cookies-F2): use isProductionLike() so staging also
  // enforces this fail-closed check, consistent with the auth-secret gate.
  if (isProductionLike() && trustProxyRaw === undefined) {
    throw new Error('FATAL: NODE_ENV=production/staging but TRUST_PROXY is unset. Set it explicitly (e.g. 1 for a single LB, 2 for nested LBs, or false to disable). Refusing to boot.');
  }
  const expressApp = app.getHttpAdapter().getInstance() as express.Application;
  expressApp.set('trust proxy', resolveTrustProxy(trustProxyRaw));
  logVaultAuthMethod();
  // RES-SVC-8: print the per-replica Postgres connection budget once at boot.
  // `max_connections` has to cover this figure × every svc replica, plus the
  // runner workers — a total nothing else in the system states out loud.
  const poolBudget = describePoolBudget();
  new Logger('DbPool').log(
    `connection budget per svc replica: writer max=${poolBudget.writerMax}, read max=${poolBudget.readMax}, health probes=${poolBudget.healthMax}, total=${poolBudget.totalPerReplica}; ` +
      `statement_timeout=${poolBudget.statementTimeoutMs === 0 ? 'disabled' : `${poolBudget.statementTimeoutMs}ms`}`,
  );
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
  // First of all, so that whatever refuses the request keeps the header.
  app.use(adpNotReachedMiddleware());
  // SECURITY (audit C1): set HTTP security headers (X-Frame-Options,
  // X-Content-Type-Options, Strict-Transport-Security, Referrer-Policy,
  // and a restrictive CSP). svc is overwhelmingly a JSON API, but it is NOT
  // exclusively one: two route families render HTML with an inline
  // `<script>` — /api/docs (Swagger UI, handled below) and the ~21 connector
  // OAuth `/connectors/<vendor>/oauth/callback` close pages
  // (buildOauthCloseHtml, src/connectors/controllers/oauthTargetOrigin.ts).
  // (SVC-XUX-001 — a prior version of this comment claimed "no inline
  // scripts anywhere outside /api/docs", which was false and meant the OAuth
  // close-page script was silently blocked by this exact policy; see
  // `oauthCallbackCspMiddleware` below for the fix.) This global policy stays
  // strict `script-src 'self'` with NO exceptions baked in here — both HTML
  // route families get their relaxation from a path-scoped SECOND helmet
  // mount that runs after this one and overwrites the header for their path
  // only (Express runs path-scoped middleware in mount order, so whichever
  // mount matches LAST wins the header for that request).
  app.use(helmet(buildGlobalHelmetOptions()));
  // SVC-XUX-001: relax script-src (via a per-request nonce, not
  // 'unsafe-inline') for exactly the OAuth-callback close-page routes so
  // their inline script can actually run — see the JSDoc on
  // oauthCallbackCspMiddleware for the full rationale. Every other route,
  // including everything above and below this line, keeps the strict global
  // policy just set.
  app.use(oauthCallbackCspMiddleware());
  app.use(cookieParser());
  mountBodyParsers(app);
  // SECURITY (XC-jwt-cors-cookies-F1): allowedHeaders must include every custom
  // request header the web client sends on CORS preflight. Missing headers cause
  // the browser to block the request before it reaches svc — silently breaking
  // the entire impersonation write path on cross-origin (sibling-subdomain)
  // deployments, which is a documented supported topology.
  //
  // X-Impersonation-Elevate / X-Impersonation-Reason: sent by the web axios
  //   interceptor on every non-GET mutating request while a platform admin is
  //   impersonating (web/src/api/client.ts). Required by
  //   PlatformImpersonationReadOnlyGuard (platform/guards/platformImpersonationReadOnly.guard.ts).
  //   X-Impersonation-Reason is base64 of the reason's UTF-8 bytes
  //   (WEB-BUG-002) — decode is fail-closed, see
  //   platform/helpers/impersonationReasonTransport.ts.
  // X-Request-Id: propagated by the client and the sse-gateway for distributed tracing.
  //
  // Keep this list in sync with every custom header the web client and gateway send.
  app.enableCors({
    origin: resolveCorsOrigins(),
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: [...CORS_ALLOWED_HEADERS],
    exposedHeaders: [...CORS_EXPOSED_HEADERS],
  });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new GlobalExceptionFilter());

  // Mount Swagger / OpenAPI 3 docs. Disabled by default whenever
  // isProductionLike() (production OR staging) unless ENABLE_SWAGGER=true, so
  // staging deployments can opt in explicitly. Sits AFTER global pipes/filters
  // so the document reflects the actual validation in effect.
  // SECURITY (audit svc-M4; SVC-SEC-228/244): when production-like we require
  // Basic-Auth on /api/docs whenever ENABLE_SWAGGER=true. The OpenAPI document
  // leaks DTO/route shapes; staging may opt in via ENABLE_SWAGGER +
  // SWAGGER_USERNAME/SWAGGER_PASSWORD — and, like every sibling gate in this
  // file, staging is held to the SAME posture as production, not the dev one.
  const swaggerEnabled = isSwaggerEnabled();
  if (swaggerEnabled) {
    // L1: Swagger UI is the ONLY route that renders HTML and needs inline
    // scripts; mount a relaxed CSP scoped to /api/docs and keep the global
    // policy strict (no 'unsafe-inline' script-src). This runs AFTER the
    // global strict helmet (above) so it overwrites the CSP header for
    // /api/docs only, and BEFORE SwaggerModule.setup so it is in the
    // middleware chain before the route handler responds.
    // Ordering rationale: Express runs path-scoped middleware in mount order,
    // so this SECOND `/api/docs` mount wins over the global helmet that ran
    // first. Reversing the order — strict global helmet after this relaxed
    // one — would let the global policy override the relaxed directives, which
    // was the pre-fix bug (relaxed CSP was unconditional but the strict global
    // helmet, mounted after it, silently won for /api/docs).
    app.use(
      '/api/docs',
      helmet({
        contentSecurityPolicy: {
          useDefaults: true,
          directives: {
            defaultSrc: ["'self'"],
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
    if (swaggerRequiresAuth()) {
      const swaggerUser = process.env.SWAGGER_USERNAME;
      const swaggerPass = process.env.SWAGGER_PASSWORD;
      if (!swaggerUser || !swaggerPass) {
        throw new Error('FATAL: ENABLE_SWAGGER=true in production requires SWAGGER_USERNAME and SWAGGER_PASSWORD to be set. Refusing to expose Swagger without auth.');
      }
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

  // Program C: mount the OAuth 2.1 authorization server on the RAW express
  // instance so its endpoints live at ROOT (/.well-known/oauth-authorization-server,
  // /authorize, /token, /register, /revoke), bypassing any Nest global prefix as
  // RFC 8414/9728 require. Runs after helmet/CORS/body-parser setup and before
  // listen — the scoped urlencoded parser it adds handles the OAuth form-encoded
  // POST bodies (the global express.json() above ignores those content types).
  mountOauth(app);

  // SECURITY/RELIABILITY (audit H19): wire NestJS SIGTERM/SIGINT handling so a
  // rolling deploy or orchestrator stop triggers onModuleDestroy /
  // onApplicationShutdown across providers — draining the Redis-stream
  // consumer, stopping reapers, and zeroing the KEK cache — instead of being
  // hard-killed mid-flight. Must be enabled before listen().
  app.enableShutdownHooks();
  await app.listen(process.env.PORT ?? 3000);
}
// Funnel any unhandled rejection / uncaught exception (e.g. a stray OTLP
// exporter promise) through a single one-line log + exit(1) instead of Node's
// default multi-line crash, so the orchestrator restarts cleanly.
installProcessGuards();

// M2: a rejected bootstrap() would otherwise become an unhandled promise
// rejection and (depending on Node flags) leave a half-initialized process
// limping. Fail loud and exit non-zero so the orchestrator restarts us.
bootstrap().catch((err) => {
  logger.error('FATAL boot error', { err });
  process.exit(1);
});
