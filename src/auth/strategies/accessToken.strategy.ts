import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { UserPermissionEntryDTO } from '@integrationbuilder/shared-dto';
import { RequestUser } from '../decorators/user.decorator';
import { UserService } from '../services/user.service';

export interface AccessTokenPayload {
  sub: string;
  username: string;
  tokenVersion: number;
  userPermissions: UserPermissionEntryDTO[];
  iat?: number;
  exp?: number;
}

export const ACCESS_TOKEN_SECRET_INJECT = 'ACCESS_TOKEN_SECRET_INJECT';

@Injectable()
export class AccessTokenStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    private readonly userService: UserService,
    @Inject(ACCESS_TOKEN_SECRET_INJECT) secret: string,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: secret,
    });
  }

  async validate(payload: AccessTokenPayload): Promise<RequestUser> {
    const user = await this.userService.findActiveById(payload.sub);
    if (!user) throw new UnauthorizedException();
    if (user.tokenVersion !== payload.tokenVersion)
      throw new UnauthorizedException();
    return {
      sub: payload.sub,
      username: payload.username,
      tokenVersion: payload.tokenVersion,
      userPermissions: payload.userPermissions ?? [],
      iat: payload.iat,
      exp: payload.exp,
    };
  }
}
