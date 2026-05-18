import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

export const MAX_VENDOR_TRACKER_LEN = 64;

/**
 * Per-(user, vendor) throttle for the credential-test probe.
 *
 * The default `ThrottlerGuard` keys its bucket by `req.ip`. Behind a reverse
 * proxy or a shared corporate egress IP that misclassifies — a single attacker
 * brute-forcing /credential-test would block legitimate co-tenants long before
 * tripping the budget themselves, AND multiple attackers behind separate proxies
 * each get a fresh budget.
 *
 * Keying by (authenticated user id, vendor) closes both gaps:
 *   - One user can't grief other users by exhausting a shared IP bucket.
 *   - One user can still credentialise multiple vendors (stripe, adp, …) in the
 *     same minute — each vendor has its own 5/min budget.
 *   - The `AccessTokenGuard` runs ahead of this guard in the @UseGuards chain so
 *     `req.user.sub` is reliably populated; the `ip` fallback is defence in
 *     depth for the impossible case where someone reorders the chain.
 *
 * The `cred-test:` prefix namespaces the tracker so it can't collide with other
 * per-user throttlers (e.g. `user:` from LoginUsernameThrottleGuard).
 *
 * getTracker signature: (req: Record<string, any>) => Promise<string>
 * — single argument, no context param (as of @nestjs/throttler v6).
 */
@Injectable()
export class PerUserVendorThrottlerGuard extends ThrottlerGuard {
  protected async getTracker(req: Record<string, any>): Promise<string> {
    const user = req.user as { sub?: string; id?: string } | undefined;
    // Namespace authed identity with `sub:` (or `uid:`) so a literal `ip:1.2.3.4`
    // sub claim can't collide with the IP-fallback branch's `ip:1.2.3.4` value.
    const userPart = user?.sub
      ? `sub:${user.sub}`
      : user?.id
        ? `uid:${user.id}`
        : `ip:${(req.ip as string | undefined) ?? 'unknown'}`;

    // Vendor comes from the route param (the canonical source for this
    // controller — :vendor in the path) and falls back to the body for
    // defence in depth.
    const params = req.params as { vendor?: unknown } | undefined;
    const body = req.body as { vendor?: unknown } | undefined;
    const rawVendor = params?.vendor ?? body?.vendor;
    const vendorPart = typeof rawVendor === 'string' && rawVendor.length > 0 ? rawVendor.slice(0, MAX_VENDOR_TRACKER_LEN) : 'unknown';

    return `cred-test:${userPart}:${vendorPart}`;
  }
}
