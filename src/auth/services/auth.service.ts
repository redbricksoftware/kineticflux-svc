import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import {
  ChangePasswordDTO,
  LoginDTO,
  LoginResponseDTO,
  RefreshTokenSession,
  User,
  UserSummaryDTO,
} from '@integrationbuilder/shared-dto';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import { Repository } from 'typeorm';
import { ACCESS_TOKEN_SECRET_INJECT } from '../strategies/accessToken.strategy';
import { REFRESH_TOKEN_SECRET_INJECT } from '../strategies/refreshToken.strategy';
import { UserService } from './user.service';

export const JWT_ACCESS_EXPIRES_IN_INJECT = 'JWT_ACCESS_EXPIRES_IN_INJECT';
export const JWT_REFRESH_EXPIRES_IN_INJECT = 'JWT_REFRESH_EXPIRES_IN_INJECT';

const REFRESH_BCRYPT_ROUNDS = 10;

function expiresInToMs(spec: string): number {
  const m = /^(\d+)([smhd])$/.exec(spec.trim());
  if (!m) throw new Error(`invalid expires-in spec: ${spec}`);
  const n = Number(m[1]);
  switch (m[2]) {
    case 's': return n * 1000;
    case 'm': return n * 60 * 1000;
    case 'h': return n * 60 * 60 * 1000;
    case 'd': return n * 24 * 60 * 60 * 1000;
  }
  /* istanbul ignore next */ throw new Error(`unreachable`);
}

@Injectable()
export class AuthService {
  constructor(
    private readonly userService: UserService,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectRepository(RefreshTokenSession) private readonly sessionRepo: Repository<RefreshTokenSession>,
    private readonly jwt: JwtService,
    @Inject(ACCESS_TOKEN_SECRET_INJECT) private readonly accessSecret: string,
    @Inject(REFRESH_TOKEN_SECRET_INJECT) private readonly refreshSecret: string,
    @Inject(JWT_ACCESS_EXPIRES_IN_INJECT) private readonly accessExpiresIn: string,
    @Inject(JWT_REFRESH_EXPIRES_IN_INJECT) private readonly refreshExpiresIn: string,
  ) {}

  async login(dto: LoginDTO): Promise<LoginResponseDTO> {
    const user = await this.userService.findActiveByEmail(dto.emailOrUserName);
    if (!user || !user.hashedPassword) throw new UnauthorizedException();
    const ok = await bcrypt.compare(dto.password, user.hashedPassword);
    if (!ok) throw new UnauthorizedException();
    return this.buildSession(user);
  }

  async refresh(payload: { sub: string; jti: string }): Promise<LoginResponseDTO> {
    const user = await this.userService.findActiveById(payload.sub);
    if (!user) throw new UnauthorizedException();

    const sessions = await this.sessionRepo.find({ where: { userId: payload.sub } });
    let matched: RefreshTokenSession | null = null;
    for (const s of sessions) {
      if (await bcrypt.compare(payload.jti, s.refreshTokenHash)) {
        matched = s;
        break;
      }
    }
    if (!matched) throw new UnauthorizedException();

    await this.sessionRepo.delete({ refreshTokenSessionId: matched.refreshTokenSessionId });
    return this.buildSession(user);
  }

  async changePassword(userId: string, dto: ChangePasswordDTO): Promise<void> {
    const user = await this.userService.findActiveById(userId);
    if (!user || !user.hashedPassword) throw new UnauthorizedException();
    const ok = await bcrypt.compare(dto.oldPassword, user.hashedPassword);
    if (!ok) throw new UnauthorizedException();

    const hashedPassword = await bcrypt.hash(dto.newPassword, REFRESH_BCRYPT_ROUNDS);
    await this.userRepo.update(
      { userId },
      { hashedPassword, tokenVersion: user.tokenVersion + 1 },
    );
    await this.sessionRepo.delete({ userId });
  }

  async logout(payload: { sub: string; jti: string }): Promise<void> {
    const sessions = await this.sessionRepo.find({ where: { userId: payload.sub } });
    for (const s of sessions) {
      if (await bcrypt.compare(payload.jti, s.refreshTokenHash)) {
        await this.sessionRepo.delete({ refreshTokenSessionId: s.refreshTokenSessionId });
        return;
      }
    }
  }

  async buildSession(user: User, platform: string = 'web', deviceInfo?: string): Promise<LoginResponseDTO> {
    const userPermissions = await this.userService.computeUserPermissions(user.userId);

    const accessToken = await this.jwt.signAsync(
      { sub: user.userId, username: user.emailOrUserName, tokenVersion: user.tokenVersion, userPermissions },
      { secret: this.accessSecret, expiresIn: this.accessExpiresIn },
    );

    const jti = randomUUID();
    const refreshToken = await this.jwt.signAsync(
      { sub: user.userId, jti },
      { secret: this.refreshSecret, expiresIn: this.refreshExpiresIn },
    );

    const refreshTokenHash = await bcrypt.hash(jti, REFRESH_BCRYPT_ROUNDS);
    const expiresAt = new Date(Date.now() + expiresInToMs(this.refreshExpiresIn));
    await this.sessionRepo.save(
      this.sessionRepo.create({
        refreshTokenHash, platform, deviceInfo, expiresAt, lastUsed: new Date(),
        user,
      }) as RefreshTokenSession,
    );

    return {
      accessToken,
      refreshToken,
      user: this.toSummary(user),
    };
  }

  toSummary(user: User): UserSummaryDTO {
    return {
      userId: user.userId,
      emailOrUserName: user.emailOrUserName,
      name: user.name,
      preferredLanguage: user.preferredLanguage,
      preferredTheme: user.preferredTheme,
      isAccountActive: user.isAccountActive,
    };
  }
}
