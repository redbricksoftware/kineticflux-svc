import { Body, Controller, Get, HttpCode, HttpStatus, Patch, Post, Res, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { CookieOptions, Response } from 'express';
import { ChangePasswordDTO, LoginDTO, LoginResponseDTO, PasswordResetConfirmDTO, PasswordResetRequestDTO, ProfileResponseDTO, UpdateProfileDTO, UserAccessResponseDTO, UserSummaryDTO } from '@kineticflux/shared-dto';
import { CurrentUser } from '../decorators/user.decorator';
import type { RequestUser } from '../decorators/user.decorator';
import { AccessTokenGuard } from '../guards/accessToken.guard';
import { RefreshTokenGuard } from '../guards/refreshToken.guard';
import { AuthService, BuiltSession } from '../services/auth.service';
import { REFRESH_COOKIE_NAME } from '../strategies/refreshToken.strategy';

function refreshCookieOptions(maxAgeMs: number): CookieOptions {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/auth',
    maxAge: maxAgeMs,
  };
}

function setRefreshCookie(res: Response, session: BuiltSession): void {
  res.cookie(REFRESH_COOKIE_NAME, session.refreshToken, refreshCookieOptions(session.refreshMaxAgeMs));
}

function clearRefreshCookie(res: Response): void {
  // Match the original Path so the browser actually clears the cookie.
  res.clearCookie(REFRESH_COOKIE_NAME, { path: '/auth' });
}

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(@Body() dto: LoginDTO, @Res({ passthrough: true }) res: Response): Promise<LoginResponseDTO> {
    const session = await this.auth.login(dto);
    setRefreshCookie(res, session);
    return session.response;
  }

  @Post('refresh_token')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RefreshTokenGuard)
  async refresh(
    @CurrentUser()
    user: { sub: string; jti: string } | { payload: { sub: string; jti: string } },
    @Res({ passthrough: true }) res: Response,
  ): Promise<LoginResponseDTO> {
    // RefreshTokenStrategy.validate returns { payload, rawToken } — pull the payload out either way.
    const payload = (user as any).payload ?? user;
    const session = await this.auth.refresh({ sub: payload.sub, jti: payload.jti });
    setRefreshCookie(res, session);
    return session.response;
  }

  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(RefreshTokenGuard)
  async logout(@CurrentUser() user: any, @Res({ passthrough: true }) res: Response): Promise<void> {
    const payload = user.payload ?? user;
    await this.auth.logout({ sub: payload.sub, jti: payload.jti });
    clearRefreshCookie(res);
  }

  @Post('change-password')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(AccessTokenGuard)
  async changePassword(@CurrentUser() user: RequestUser, @Body() dto: ChangePasswordDTO): Promise<void> {
    await this.auth.changePassword(user.sub, dto);
  }

  @Post('password-reset/request')
  @HttpCode(HttpStatus.NO_CONTENT)
  async requestPasswordReset(@Body() dto: PasswordResetRequestDTO): Promise<void> {
    await this.auth.requestPasswordReset(dto);
  }

  @Post('password-reset/confirm')
  @HttpCode(HttpStatus.NO_CONTENT)
  async confirmPasswordReset(@Body() dto: PasswordResetConfirmDTO): Promise<void> {
    await this.auth.confirmPasswordReset(dto);
  }

  @Patch('update-profile')
  @UseGuards(AccessTokenGuard)
  updateProfile(@CurrentUser() user: RequestUser, @Body() dto: UpdateProfileDTO): Promise<UserSummaryDTO> {
    return this.auth.updateProfile(user.sub, dto);
  }

  @Get('profile')
  @UseGuards(AccessTokenGuard)
  profile(@CurrentUser() user: RequestUser): Promise<ProfileResponseDTO> {
    return this.auth.getProfile(user.sub);
  }

  @Get('useraccess')
  @UseGuards(AccessTokenGuard)
  useraccess(@CurrentUser() user: RequestUser): Promise<UserAccessResponseDTO> {
    return this.auth.getUserAccess(user.sub);
  }
}
