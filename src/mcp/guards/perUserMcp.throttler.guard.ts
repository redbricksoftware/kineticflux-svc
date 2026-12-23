import { Injectable } from '@nestjs/common';
import { ThrottlerGuard, type ThrottlerRequest } from '@nestjs/throttler';

// MCP tool calls can drive downstream service reads. An uncapped endpoint is a path to abuse under a
// valid JWT. Sec AS1 W10.
const MCP_CALLS_PER_MINUTE = 60;

/**
 * Per-user throttle for the MCP controller.
 *
 * The default `ThrottlerGuard` keys its bucket by `req.ip`. Behind a reverse
 * proxy or a shared corporate egress IP that misclassifies — a single attacker
 * brute-forcing the MCP endpoint would block legitimate co-tenants long before
 * tripping the budget themselves, AND multiple attackers behind separate proxies
 * each get a fresh budget.
 *
 * Keying by authenticated user identity closes both gaps:
 *   - One user can't grief other users by exhausting a shared IP bucket.
 *   - The `McpJwtAuthGuard` runs ahead of this guard in the @UseGuards chain so
 *     `req.user.sub` is reliably populated; the `ip` fallback is defence in
 *     depth for the impossible case where someone reorders the chain.
 *
 * The `mcp:` prefix namespaces the tracker so it can't collide with other
 * per-user throttlers (e.g. `cred-test:` from PerUserVendorThrottlerGuard or
 * `user:` from LoginUsernameThrottleGuard).
 *
 * The `sub:` namespace prevents a literal `ip:1.2.3.4` sub claim colliding
 * with the IP-fallback branch's `ip:1.2.3.4` value.
 *
 * Unlike PerUserVendorThrottlerGuard there is no tracker-length cap: that guard
 * caps a route-param-derived `vendor` segment, whereas `sub`/`id` here come from
 * the verified JWT payload (server-minted, fixed-length user id), so an
 * adversary can't inflate the tracker key.
 *
 * The limit is set here and not with @Throttle(): the global guard, which counts per address, reads
 * that decorator too, and people behind one address would share the limit of one (svc-065-05).
 *
 * Every tool call counts, also the many that one request may carry as a JSON-RPC batch.
 *
 * getTracker signature: (req: Record<string, unknown>) => Promise<string>
 * — single argument, no context param (as of @nestjs/throttler v6).
 */
@Injectable()
export class PerUserMcpThrottlerGuard extends ThrottlerGuard {
  override async onModuleInit(): Promise<void> {
    await super.onModuleInit();
    this.throttlers = [{ name: 'default', ttl: 60_000, limit: MCP_CALLS_PER_MINUTE }];
  }

  protected override async handleRequest(request: ThrottlerRequest): Promise<boolean> {
    const { body } = request.context.switchToHttp().getRequest<{ body?: unknown }>();
    const calls = Array.isArray(body) ? body.filter((m) => (m as { method?: unknown } | null)?.method === 'tools/call').length : 1;
    for (let i = 1; i < calls; i++) await super.handleRequest(request);
    return super.handleRequest(request);
  }

  protected getTracker(req: Record<string, unknown>): Promise<string> {
    const user = req.user as { sub?: string; id?: string } | undefined;
    // Namespace authed identity with `sub:` (or `uid:`) so a literal `ip:1.2.3.4`
    // sub claim can't collide with the IP-fallback branch's `ip:1.2.3.4` value.
    const tracker = user?.sub ? `mcp:sub:${user.sub}` : user?.id ? `mcp:uid:${user.id}` : `mcp:ip:${(req.ip as string | undefined) ?? 'unknown'}`;

    return Promise.resolve(tracker);
  }
}
