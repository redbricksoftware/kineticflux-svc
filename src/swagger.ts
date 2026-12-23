import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import basicAuth from 'express-basic-auth';
import helmet from 'helmet';
import { isSwaggerEnabled, swaggerRequiresAuth } from './httpHardening.js';

/**
 * Mount Swagger / OpenAPI 3 docs. Disabled by default whenever
 * isProductionLike() (production OR staging) unless ENABLE_SWAGGER=true, so
 * staging deployments can opt in explicitly. Sits AFTER global pipes/filters
 * so the document reflects the actual validation in effect.
 * SECURITY (audit svc-M4; SVC-SEC-228/244): when production-like we require
 * Basic-Auth on /api/docs whenever ENABLE_SWAGGER=true. The OpenAPI document
 * leaks DTO/route shapes; staging may opt in via ENABLE_SWAGGER +
 * SWAGGER_USERNAME/SWAGGER_PASSWORD — and, like every sibling gate in this
 * file, staging is held to the SAME posture as production, not the dev one.
 */
export function mountSwagger(app: INestApplication): void {
  if (!isSwaggerEnabled()) return;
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
    // Both under api/docs, where the password is asked for. The defaults are beside it (`api/docs-yaml`).
    jsonDocumentUrl: 'api/docs/openapi.json',
    yamlDocumentUrl: 'api/docs/openapi.yaml',
  });
}
