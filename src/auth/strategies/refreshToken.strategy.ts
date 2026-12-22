import { Inject, Injectable } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { Request } from 'express';
import { Strategy } from 'passport-jwt';

export interface RefreshTokenPayload {
  sub: string;
  /** Used up by the next refresh. */
  jti: string;
  /** The session, which stays the same through all refreshes. Missing in tokens from before web-904. */
  sid?: string;
  iat?: number;
  exp?: number;
}

export const REFRESH_TOKEN_SECRET_INJECT = 'REFRESH_TOKEN_SECRET_INJECT';

export const REFRESH_COOKIE_NAME = 'kf_refresh';

export const extractFromCookie = (req: Request): string | null => {
  const cookies = (req?.cookies ?? {}) as Record<string, unknown>;
  const v = cookies[REFRESH_COOKIE_NAME];
  return typeof v === 'string' && v.length > 0 ? v : null;
};

/**
 * Build the passport-jwt options for the refresh-token strategy.
 *
 * Pinning `algorithms: ['HS256']` (G13) prevents algorithm-confusion: we sign
 * refresh tokens with HS256, so verification must accept only HS256. Extracted
 * as a factory so the options are unit-testable.
 */
export function buildRefreshTokenStrategyOptions(secret: string) {
  return {
    jwtFromRequest: extractFromCookie,
    ignoreExpiration: false,
    secretOrKey: secret,
    // 'HS256' literal (not widened string) so it satisfies passport-jwt's Algorithm[].
    algorithms: ['HS256' as const],
    passReqToCallback: true as const,
  };
}

@Injectable()
export class RefreshTokenStrategy extends PassportStrategy(Strategy, 'jwt-refresh') {
  constructor(@Inject(REFRESH_TOKEN_SECRET_INJECT) secret: string) {
    super(buildRefreshTokenStrategyOptions(secret));
  }

  validate(req: Request, payload: RefreshTokenPayload): Promise<{ payload: RefreshTokenPayload; rawToken: string }> {
    const rawToken = extractFromCookie(req) ?? '';
    return Promise.resolve({ payload, rawToken });
  }
}
