import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { UserPermissionEntryDTO } from '@kineticflux/shared-dto';
import { RequestUser } from '../decorators/user.decorator.js';
import { UserService } from '../services/user.service.js';

export interface AccessTokenPayload {
  sub: string;
  username: string;
  tokenVersion: number;
  userPermissions: UserPermissionEntryDTO[];
  /** When the session began, in seconds as in OpenID Connect. */
  auth_time?: number;
  iat?: number;
  exp?: number;
}

export const ACCESS_TOKEN_SECRET_INJECT = 'ACCESS_TOKEN_SECRET_INJECT';

/**
 * Build the passport-jwt options for the access-token strategy.
 *
 * Pinning `algorithms: ['HS256']` (G13) is a security control: without it,
 * passport-jwt accepts any algorithm the token header declares for the given
 * secret, which opens the door to algorithm-confusion attacks. We sign with
 * HS256, so verification must accept only HS256. Extracted as a factory so the
 * options are unit-testable without standing up the passport machinery.
 */
export function buildAccessTokenStrategyOptions(secret: string) {
  return {
    jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
    ignoreExpiration: false,
    secretOrKey: secret,
    // 'HS256' literal (not widened string) so it satisfies passport-jwt's Algorithm[].
    algorithms: ['HS256' as const],
  };
}

@Injectable()
export class AccessTokenStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    private readonly userService: UserService,
    @Inject(ACCESS_TOKEN_SECRET_INJECT) secret: string,
  ) {
    super(buildAccessTokenStrategyOptions(secret));
  }

  async validate(payload: AccessTokenPayload): Promise<RequestUser> {
    const user = await this.userService.findActiveById(payload.sub);
    if (!user) throw new UnauthorizedException();
    if (user.tokenVersion !== payload.tokenVersion) throw new UnauthorizedException();
    return {
      sub: payload.sub,
      username: payload.username,
      tokenVersion: payload.tokenVersion,
      userPermissions: payload.userPermissions ?? [],
      mustChangePassword: user.mustChangePassword,
      iat: payload.iat,
      exp: payload.exp,
    };
  }
}
