import type { INestApplication } from '@nestjs/common';
import express from 'express';
import type { Redis } from 'ioredis';
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { getPublicBaseUrl } from '../oauth.config.js';
import { KfOAuthServerProvider } from '../provider/kfOAuthServerProvider.js';
import { OAuthClientService } from '../services/oauthClient.service.js';
import { OAuthTokenService } from '../services/oauthToken.service.js';
import { McpServerLookupService } from '../services/mcpServerLookup.service.js';
import { OauthAuditService } from '../services/oauthAudit.service.js';
import { clientCredentialsBranch } from './clientCredentialsBranch.js';
import { oauthThrottle } from './oauthThrottle.js';

/**
 * The three OAuth POST endpoints that carry `application/x-www-form-urlencoded`
 * bodies. `/authorize` is GET (query params) so it needs no body parser.
 */
const OAUTH_FORM_ENCODED_PATHS = ['/token', '/register', '/revoke'];

/**
 * Mounts the OAuth 2.1 authorization server (spec C) on svc's RAW express
 * instance so its endpoints live at ROOT — `/.well-known/oauth-authorization-server`,
 * `/authorize`, `/token`, `/register`, `/revoke` — as RFC 8414/9728 require
 * (they must bypass any Nest global prefix).
 *
 * Middleware order (each `use` runs in registration order):
 *   1. `express.urlencoded` — scoped to the three form-encoded POST paths. svc
 *      mounts NO global urlencoded parser (only split-limit `express.json()`),
 *      and json() ignores form-encoded bodies, so this scoped parser is the
 *      only thing that populates `req.body` for /token, /register, /revoke
 *      without touching the JSON API surface.
 *   2. `oauthThrottle` — per-IP fixed-window limiter for the four OAuth routes;
 *      passes every other path straight through.
 *   3. `clientCredentialsBranch` — handles the machine-to-machine grant the SDK
 *      router refuses; falls through for every other request.
 *   4. `mcpAuthRouter` — the SDK's AS: /authorize, /token (auth-code +
 *      refresh), /register (DCR), /revoke, and metadata discovery. Its built-in
 *      per-endpoint rate limiting is DISABLED because our Redis throttle (step
 *      2) is the single cluster-shared limiter — the SDK's in-memory limiters
 *      would give an N-pod deployment N× the intended budget.
 *
 * Called once from `main.ts` after the helmet/CORS/body-parser setup and before
 * `app.listen`.
 */
export function mountOauth(app: INestApplication): void {
  const provider = app.get(KfOAuthServerProvider);
  const clientService = app.get(OAuthClientService);
  const tokenService = app.get(OAuthTokenService);
  const serverLookup = app.get(McpServerLookupService);
  const auditService = app.get(OauthAuditService);
  const redis = app.get<Redis>(SHARED_REDIS_CLIENT);

  const expressApp = app.getHttpAdapter().getInstance() as express.Application;

  expressApp.use(OAUTH_FORM_ENCODED_PATHS, express.urlencoded({ extended: false }));
  expressApp.use(oauthThrottle(redis));
  expressApp.use(clientCredentialsBranch(clientService, tokenService, serverLookup, auditService));
  expressApp.use(
    mcpAuthRouter({
      provider,
      issuerUrl: new URL(getPublicBaseUrl()),
      scopesSupported: ['mcp'],
      authorizationOptions: { rateLimit: false },
      tokenOptions: { rateLimit: false },
      clientRegistrationOptions: { rateLimit: false },
      revocationOptions: { rateLimit: false },
    }),
  );
}
