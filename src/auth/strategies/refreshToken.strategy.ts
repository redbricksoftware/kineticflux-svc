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

const extractFromBody = (req: Request): string | null => {
  const body = (req?.body ?? {}) as { refreshToken?: unknown };
  return typeof body.refreshToken === 'string' ? body.refreshToken : null;
};

@Injectable()
export class RefreshTokenStrategy extends PassportStrategy(
  Strategy,
  'jwt-refresh',
) {
  constructor(@Inject(REFRESH_TOKEN_SECRET_INJECT) secret: string) {
    super({
      jwtFromRequest: extractFromBody,
      ignoreExpiration: false,
      secretOrKey: secret,
      passReqToCallback: true,
    });
  }

  async validate(
    req: Request,
    payload: RefreshTokenPayload,
  ): Promise<{ payload: RefreshTokenPayload; rawToken: string }> {
    const rawToken = extractFromBody(req) ?? '';
    return { payload, rawToken };
  }
}
