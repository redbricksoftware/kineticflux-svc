import { createHash, timingSafeEqual } from 'node:crypto';
import { Injectable, InternalServerErrorException, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import type { CookieOptions, Request, Response } from 'express';
import { map, type Observable } from 'rxjs';

/**
 * Ties a connector OAuth flow to the browser that started it (svc-038-01).
 *
 * The signed `state` proves that OUR /start route issued it, not that the
 * browser on the callback is the one that asked for it. Without this check an
 * attacker starts a flow in their own organization, sends the consent URL to a
 * victim, and the victim's vendor account is attached to the attacker's
 * organization.
 *
 * /start sets a cookie derived from the state it hands out; /callback accepts
 * the state only together with that cookie. The attacker knows the state, but
 * cannot put a cookie into the victim's browser: it is host-only, and over
 * https it carries the `__Host-` prefix, so a sibling subdomain cannot plant
 * it either. Nothing is stored on the server, so any replica can finish a flow.
 *
 * There is one cookie PER FLOW, named after the state, so several connections
 * in progress in one browser do not overwrite each other.
 *
 * SameSite=Lax, not Strict: the callback is a top-level GET coming from the
 * vendor's site, on which the browser withholds Strict cookies.
 */
const COOKIE_PREFIX = 'kf_oauth_';

/** Same as the state's own validity window (STATE_TTL_MS in both service bases). */
const COOKIE_MAX_AGE_MS = 10 * 60 * 1000;

const digest = (state: string): string => createHash('sha256').update(state).digest('hex');

function cookieFor(req: Request, state: string): { name: string; value: string; options: CookieOptions } {
  const value = digest(state);
  const name = `${COOKIE_PREFIX}${value.slice(0, 16)}`;
  return {
    name: req.secure ? `__Host-${name}` : name,
    value,
    options: { httpOnly: true, secure: req.secure, sameSite: 'lax', path: '/' },
  };
}

/** True when this browser carries the cookie that /start set for `state`. */
export function isStartedByThisBrowser(req: Request, state: string): boolean {
  // `?state=a&state=b` reaches the controller as an array.
  if (typeof state !== 'string') return false;
  const { name, value } = cookieFor(req, state);
  const presented = (req.cookies as Record<string, unknown> | undefined)?.[name];
  if (typeof presented !== 'string') return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(value);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function clearBrowserBinding(req: Request, res: Response, state: string): void {
  const { name, options } = cookieFor(req, state);
  res.clearCookie(name, options);
}

/**
 * Sets the cookie on every response that hands out an `authorizeUrl`. Mounted
 * on {@link BaseOauthController}, so each vendor controller inherits it.
 */
@Injectable()
export class OauthBrowserBindingInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    return next.handle().pipe(
      map((body: unknown) => {
        const authorizeUrl = (body as { authorizeUrl?: unknown } | null | undefined)?.authorizeUrl;
        if (typeof authorizeUrl !== 'string') return body;
        const state = new URL(authorizeUrl).searchParams.get('state');
        if (!state) throw new InternalServerErrorException('OAuth authorize URL carries no state.');
        const { name, value, options } = cookieFor(http.getRequest<Request>(), state);
        http.getResponse<Response>().cookie(name, value, { ...options, maxAge: COOKIE_MAX_AGE_MS });
        return body;
      }),
    );
  }
}
