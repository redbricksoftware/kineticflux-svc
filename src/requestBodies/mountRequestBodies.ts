import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { AgentAuthService } from '../agents/services/agentAuth.service.js';
import { ACCESS_TOKEN_SECRET_INJECT } from '../auth/strategies/accessToken.strategy.js';
import { OAuthTokenService } from '../oauth/services/oauthToken.service.js';
import { requirePosIntEnv } from '../shared/config/requirePosIntEnv.js';
import { WebhookRateLimitGuard } from '../triggers/guards/webhook-rate-limit.guard.js';
import { Callers } from './callers.js';
import { DEFAULT_BODY_BUDGET_MB, MIN_BODY_BUDGET_MB, requestBodies } from './requestBodies.js';

const DEFAULT_MAX_CONNECTIONS = 10_000;

/** The head of a request must be there by then. */
const HEAD_WITHIN_MS = 20_000;
/** The whole request. The limits per body are shorter; this one is for a body that nobody reads. */
const REQUEST_WITHIN_MS = 120_000;

/** Reads the bodies of the requests of this app. Its own parsers must be off (`bodyParser: false`). */
export function mountRequestBodies(app: INestApplication): void {
  const agents = app.get(AgentAuthService);
  const mcpTokens = app.get(OAuthTokenService);
  const webhookLimit = app.get(WebhookRateLimitGuard);
  const callers = new Callers({
    accessTokenSecret: app.get<string>(ACCESS_TOKEN_SECRET_INJECT),
    mcpSubject: async (token) => (await mcpTokens.verifyAccessToken(token)).sub,
    agentId: async (token, sourceIp) => (await agents.verifyBearer(token, sourceIp)).agentId,
  });
  app.use(
    requestBodies({
      budgetMb: requirePosIntEnv('HTTP_BODY_BUDGET_MB', process.env.HTTP_BODY_BUDGET_MB, DEFAULT_BODY_BUDGET_MB, MIN_BODY_BUDGET_MB),
      callerOf: (req, path) => callers.of(req, path),
      countWebhook: (req) => webhookLimit.countAddress(req),
    }),
  );
}

/** What Node itself refuses: connections beyond the limit, and requests that do not come to an end. */
export function limitConnections(server: Pick<Server, 'headersTimeout' | 'requestTimeout' | 'maxConnections'>): void {
  server.headersTimeout = HEAD_WITHIN_MS;
  server.requestTimeout = REQUEST_WITHIN_MS;
  server.maxConnections = requirePosIntEnv('HTTP_MAX_CONNECTIONS', process.env.HTTP_MAX_CONNECTIONS, DEFAULT_MAX_CONNECTIONS, 100);
}
