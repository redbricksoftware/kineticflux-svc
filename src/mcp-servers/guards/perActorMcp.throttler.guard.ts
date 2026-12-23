// svc/src/mcp-servers/guards/perActorMcp.throttler.guard.ts
import { Injectable } from '@nestjs/common';
import { PerUserMcpThrottlerGuard } from '../../mcp/guards/perUserMcp.throttler.guard.js';
import type { McpActor } from '../../oauth/oauth.types.js';

/**
 * Per-actor throttle for the virtual MCP server runtime endpoint
 * (`McpServerRuntimeController`, program D task 8).
 *
 * Counts as `PerUserMcpThrottlerGuard` (the Assist MCP throttler) does, with its limit, but keys off
 * `req.mcpActor` — the principal `McpOAuthGuard` (program C) attaches after
 * verifying the OAuth 2.1 access token — rather than `req.user`. A single IP
 * bucket would let one attacker exhaust a shared-egress co-tenant's budget, or
 * let multiple attackers behind separate proxies each get a fresh budget; keying
 * by the authenticated actor closes both gaps.
 *
 * `McpOAuthGuard` runs ahead of this guard in the `@UseGuards` chain (see
 * `McpServerRuntimeController`), so `req.mcpActor` is reliably populated for any
 * request that reaches this guard. The `ip` fallback is defence in depth for the
 * (should-be-impossible) case of a reordered chain or a guard-bypass bug.
 *
 * The `mcp-server:` prefix namespaces the tracker so it can't collide with the
 * Assist MCP throttler's `mcp:` prefix or any other per-actor throttler.
 *
 * getTracker signature: (req: Record<string, unknown>) => Promise<string>
 * — single argument, no context param (as of @nestjs/throttler v6).
 */
@Injectable()
export class PerActorMcpThrottlerGuard extends PerUserMcpThrottlerGuard {
  protected override getTracker(req: Record<string, unknown>): Promise<string> {
    const a = req.mcpActor as McpActor | undefined;
    const key = a?.kind === 'user' && a.userId ? `mcp-server:user:${a.userId}` : a?.kind === 'client' ? `mcp-server:client:${a.clientId}` : `mcp-server:ip:${(req.ip as string | undefined) ?? 'unknown'}`;
    return Promise.resolve(key);
  }
}
