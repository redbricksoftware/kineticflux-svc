import { Inject, Injectable } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { Request } from 'express';
import { Strategy } from 'passport-jwt';

export interface RefreshTokenPayload {
  sub: string;
  jti: string;
  iat?: number;
  exp?: number;
}

export const REFRESH_TOKEN_SECRET_INJECT = 'REFRESH_TOKEN_SECRET_INJECT';

export const REFRESH_COOKIE_NAME = 'kf_refresh';

const extractFromCookie = (req: Request): string | null => {
  const cookies = (req?.cookies ?? {}) as Record<string, unknown>;
  const v = cookies[REFRESH_COOKIE_NAME];
  return typeof v === 'string' && v.length > 0 ? v : null;
};

@Injectable()
export class RefreshTokenStrategy extends PassportStrategy(Strategy, 'jwt-refresh') {
  constructor(@Inject(REFRESH_TOKEN_SECRET_INJECT) secret: string) {
    super({
      jwtFromRequest: extractFromCookie,
      ignoreExpiration: false,
      secretOrKey: secret,
      passReqToCallback: true,
    });
  }

  async validate(req: Request, payload: RefreshTokenPayload): Promise<{ payload: RefreshTokenPayload; rawToken: string }> {
    const rawToken = extractFromCookie(req) ?? '';
    return { payload, rawToken };
  }
}
