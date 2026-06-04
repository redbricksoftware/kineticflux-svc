import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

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
 * getTracker signature: (req: Record<string, unknown>) => Promise<string>
 * — single argument, no context param (as of @nestjs/throttler v6).
 */
@Injectable()
export class PerUserMcpThrottlerGuard extends ThrottlerGuard {
  protected getTracker(req: Record<string, unknown>): Promise<string> {
    const user = req.user as { sub?: string; id?: string } | undefined;
    // Namespace authed identity with `sub:` (or `uid:`) so a literal `ip:1.2.3.4`
    // sub claim can't collide with the IP-fallback branch's `ip:1.2.3.4` value.
    const tracker = user?.sub ? `mcp:sub:${user.sub}` : user?.id ? `mcp:uid:${user.id}` : `mcp:ip:${(req.ip as string | undefined) ?? 'unknown'}`;

    return Promise.resolve(tracker);
  }
}
