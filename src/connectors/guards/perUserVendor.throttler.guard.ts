import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

export const MAX_VENDOR_TRACKER_LEN = 64;

/** Named throttler this guard owns exclusively — see SVC-BUG-320 note on `onModuleInit` below. */
export const CRED_TEST_THROTTLER_NAME = 'cred-test';
/** Default (fallback) budget, overridable per-route via `@Throttle({ [CRED_TEST_THROTTLER_NAME]: {...} })`. */
export const CRED_TEST_DEFAULT_TTL_MS = 60_000;
export const CRED_TEST_DEFAULT_LIMIT = 5;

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
 * getTracker signature: (req: Record<string, unknown>) => Promise<string>
 * — single argument, no context param (as of @nestjs/throttler v6).
 *
 * SVC-BUG-320 — `onModuleInit` override, why this exists:
 *
 * Every `ThrottlerGuard` instance in the app — INCLUDING the globally
 * registered, IP-keyed `ThrottlerGuard` (`APP_GUARD` in app.module.ts, which
 * runs pre-auth) — is constructed with the SAME injected, app-wide
 * `ThrottlerModuleOptions` (one `ThrottlerModule.forRootAsync()` at the
 * root). `ThrottlerGuard.canActivate` loops over `this.throttlers`, which
 * `onModuleInit` populates straight from that shared options object; a route
 * decorator like `@Throttle({ default: {...} })` is read by, and applied to,
 * EVERY guard whose `this.throttlers` contains a `'default'` entry — not
 * just the guard class the developer "meant" it for.
 *
 * The credential-test route used to override the shared `'default'` name to
 * 5/min. That tightened 5/min applied to BOTH this guard (good — 5/min per
 * (user, vendor)) AND the global IP-keyed guard (bad — 5/min per IP, running
 * BEFORE auth). A single unauthenticated flooder behind a shared NAT/proxy
 * IP could exhaust that 5-request bucket and lock out every legitimate
 * co-tenant/admin — reinstating exactly the shared-IP griefing this guard
 * exists to prevent.
 *
 * Overriding `onModuleInit` to replace `this.throttlers` with a throttlers
 * list this guard OWNS (a single `CRED_TEST_THROTTLER_NAME` entry, never
 * shared with the app-wide config) means a route's
 * `@Throttle({ [CRED_TEST_THROTTLER_NAME]: {...} })` override is read ONLY
 * by guard instances whose own `this.throttlers` declares that name — i.e.
 * only this guard. The global default guard's `this.throttlers` still comes
 * from the shared app-wide config and never sees `'cred-test'`, so it can
 * never apply this guard's tighter limit. The credential-test route pairs
 * this with `@SkipThrottle()` (defaults to `{ default: true }`) so the
 * global guard's generic 300/min-per-IP `'default'` budget does not ALSO
 * apply pre-auth — this guard's per-(user, vendor) budget is the sole
 * enforcement for this route, by design (contrast with
 * `LoginUsernameThrottleGuard`, which deliberately layers ON TOP OF the
 * shared `'default'` IP budget rather than replacing it — that route wants
 * both).
 *
 * `super.onModuleInit()` runs first so `commonOptions` (notably the
 * app-wide `skipIf`, which disables throttling under `NODE_ENV=test`) is
 * still populated from the shared options — only `this.throttlers` itself
 * is replaced.
 */
@Injectable()
export class PerUserVendorThrottlerGuard extends ThrottlerGuard {
  async onModuleInit(): Promise<void> {
    await super.onModuleInit();
    this.throttlers = [{ name: CRED_TEST_THROTTLER_NAME, ttl: CRED_TEST_DEFAULT_TTL_MS, limit: CRED_TEST_DEFAULT_LIMIT }];
  }

  protected getTracker(req: Record<string, unknown>): Promise<string> {
    const user = req.user as { sub?: string; id?: string } | undefined;
    // Namespace authed identity with `sub:` (or `uid:`) so a literal `ip:1.2.3.4`
    // sub claim can't collide with the IP-fallback branch's `ip:1.2.3.4` value.
    const userPart = user?.sub ? `sub:${user.sub}` : user?.id ? `uid:${user.id}` : `ip:${(req.ip as string | undefined) ?? 'unknown'}`;

    // Vendor comes from the route param (the canonical source for this
    // controller — :vendor in the path) and falls back to the body for
    // defence in depth.
    const params = req.params as { vendor?: unknown } | undefined;
    const body = req.body as { vendor?: unknown } | undefined;
    const rawVendor = params?.vendor ?? body?.vendor;
    const vendorPart = typeof rawVendor === 'string' && rawVendor.length > 0 ? rawVendor.slice(0, MAX_VENDOR_TRACKER_LEN) : 'unknown';

    return Promise.resolve(`cred-test:${userPart}:${vendorPart}`);
  }
}
