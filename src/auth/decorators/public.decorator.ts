import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'is_public_route';

/**
 * Exempts a route from the global authentication + authorization pipeline
 * (the global AccessTokenGuard + PermissionsRESTGuard registered as APP_GUARD
 * in app.module.ts).
 *
 * Use for routes that:
 *   - are intentionally unauthenticated (login, refresh, password-reset,
 *     health), or
 *   - carry their OWN authentication via a controller-scoped guard
 *     (webhook HMAC / poll API key, internal SVC_INTERNAL_TOKEN endpoints,
 *     agent bearer, MCP auth bridge).
 *
 * The route's own @UseGuards(...) still runs and enforces its real auth.
 *
 * For routes that DO require a logged-in user (JWT) but intentionally carry no
 * permission requirement (catalog reads, user self-service), use
 * @NoPermissionCheck() instead — it keeps authentication and skips only the
 * permission check.
 */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
