import { Body, Controller, Get, HttpCode, HttpStatus, Patch, Post, Res, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiBearerAuth, ApiCookieAuth, ApiNoContentResponse, ApiOkResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

// SECURITY (audit C2): tight rate limit on credential-handling routes.
// 10 requests / minute / IP across login, refresh, password-reset. The
// global ThrottlerModule registration in AppModule ships a 300/min default
// for everything else. This is IP-based; a per-username layer is a follow-up.
const AUTH_THROTTLE = { default: { ttl: 60_000, limit: 10 } } as const;
import type { CookieOptions, Response } from 'express';
import { ChangePasswordDTO, LoginDTO, LoginResponseDTO, PasswordResetConfirmDTO, PasswordResetRequestDTO, ProfileResponseDTO, UpdateProfileDTO, UserAccessResponseDTO, UserSummaryDTO } from '@kineticflux/shared-dto';
import { CurrentUser } from '../decorators/user.decorator.js';
import type { RequestUser } from '../decorators/user.decorator.js';
import { NoPermissionCheck } from '../decorators/permissions.decorator.js';
import { Public } from '../decorators/public.decorator.js';
import { AccessTokenGuard } from '../guards/accessToken.guard.js';
import { LoginUsernameThrottleGuard } from '../guards/login-username-throttle.guard.js';
import { RefreshTokenGuard } from '../guards/refreshToken.guard.js';
import { AuthService, BuiltSession } from '../services/auth.service.js';
import { REFRESH_COOKIE_NAME } from '../strategies/refreshToken.strategy.js';

function refreshCookieOptions(maxAgeMs: number): CookieOptions {
  return {
    httpOnly: true,
    // SECURITY (audit svc-M1): 'strict' blocks the cookie on any cross-site
    // navigation or fetch, including top-level GET. The web app is served from
    // the same origin (or a sibling subdomain via cross-site cookies), so the
    // login UX is unaffected.
    sameSite: 'strict',
    // L3 (tracker 9.2): mark Secure in every HTTPS-served environment, not only
    // production. Staging runs over HTTPS too, so a `secure` flag gated on
    // production alone would have left the refresh cookie sendable over plain
    // HTTP in staging. Local dev (NODE_ENV=development or unset — start:dev sets
    // none) serves over http, so it stays non-Secure there.
    secure: process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging',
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

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('login')
  @Public()
  @UseGuards(LoginUsernameThrottleGuard)
  @Throttle(AUTH_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Log in with email and password',
    description:
      'Public — no auth. Verifies credentials and issues an access token in the body plus a HttpOnly refresh-token cookie scoped to /auth. Use the access token as `Authorization: Bearer <token>` (or rely on the refresh cookie + /auth/refresh_token).',
  })
  @ApiOkResponse({ type: LoginResponseDTO, description: 'Authenticated; refresh cookie set.' })
  @ApiUnauthorizedResponse({ description: 'Invalid credentials or inactive account.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the body.' })
  async login(@Body() dto: LoginDTO, @Res({ passthrough: true }) res: Response): Promise<LoginResponseDTO> {
    const session = await this.auth.login(dto);
    setRefreshCookie(res, session);
    return session.response;
  }

  @Post('refresh_token')
  @Public()
  @Throttle(AUTH_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @UseGuards(RefreshTokenGuard)
  @ApiCookieAuth('kf_refresh')
  @ApiOperation({
    summary: 'Exchange refresh-token cookie for a fresh access token',
    description:
      'Reads the refresh-token cookie set at /auth/login, rotates it, and returns a new access token. Requires a valid refresh-token cookie — Swagger UI cannot set HttpOnly cookies, so call this from a tool that can (e.g. the web app or curl with -b).',
  })
  @ApiOkResponse({ type: LoginResponseDTO, description: 'Refresh succeeded; cookie rotated.' })
  @ApiUnauthorizedResponse({ description: 'Missing, expired, or revoked refresh token.' })
  async refresh(
    @CurrentUser()
    user: { sub: string; jti: string } | { payload: { sub: string; jti: string } },
    @Res({ passthrough: true }) res: Response,
  ): Promise<LoginResponseDTO> {
    // RefreshTokenStrategy.validate returns { payload, rawToken } — pull the payload out either way.
    const payload = 'payload' in user ? user.payload : user;
    const session = await this.auth.refresh({ sub: payload.sub, jti: payload.jti });
    setRefreshCookie(res, session);
    return session.response;
  }

  @Post('logout')
  @Public()
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(RefreshTokenGuard)
  @ApiCookieAuth('kf_refresh')
  @ApiOperation({
    summary: 'Log out the current refresh-token session',
    description: 'Revokes the refresh-token session matching the cookie and clears the cookie. Access tokens already issued remain valid until their TTL expires.',
  })
  @ApiNoContentResponse({ description: 'Session revoked and cookie cleared.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid refresh token.' })
  async logout(
    @CurrentUser()
    user: { sub: string; jti: string } | { payload: { sub: string; jti: string } },
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    const payload = 'payload' in user ? user.payload : user;
    await this.auth.logout({ sub: payload.sub, jti: payload.jti });
    clearRefreshCookie(res);
  }

  @Post('change-password')
  @NoPermissionCheck()
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(AccessTokenGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Change the current user's password",
    description: 'Verifies the supplied old password and updates to the new one. Bumps tokenVersion which invalidates all other sessions.',
  })
  @ApiNoContentResponse({ description: 'Password changed; other sessions invalidated.' })
  @ApiBadRequestResponse({ description: 'Validation failure or old password mismatch.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  async changePassword(@CurrentUser() user: RequestUser, @Body() dto: ChangePasswordDTO): Promise<void> {
    await this.auth.changePassword(user.sub, dto);
  }

  @Post('password-reset/request')
  @Public()
  @Throttle(AUTH_THROTTLE)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Request a password-reset email',
    description: 'Public — no auth. Always returns 204 to avoid leaking whether the email is registered. Sends a reset link if the address matches an account.',
  })
  @ApiNoContentResponse({ description: 'Request accepted (regardless of whether the address exists).' })
  @ApiBadRequestResponse({ description: 'Validation failure on the body.' })
  async requestPasswordReset(@Body() dto: PasswordResetRequestDTO): Promise<void> {
    await this.auth.requestPasswordReset(dto);
  }

  @Post('password-reset/confirm')
  @Public()
  @Throttle(AUTH_THROTTLE)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Confirm a password reset using the emailed token',
    description: 'Public — no auth. Validates the token and sets the new password. Bumps tokenVersion which invalidates all sessions.',
  })
  @ApiNoContentResponse({ description: 'Password reset; all sessions invalidated.' })
  @ApiBadRequestResponse({ description: 'Validation failure, invalid token, or expired token.' })
  async confirmPasswordReset(@Body() dto: PasswordResetConfirmDTO): Promise<void> {
    await this.auth.confirmPasswordReset(dto);
  }

  @Patch('update-profile')
  @NoPermissionCheck()
  @UseGuards(AccessTokenGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Update the current user's profile fields",
    description: 'Updates display name, locale, theme, or notification preferences. Returns the updated user summary.',
  })
  @ApiOkResponse({ type: UserSummaryDTO, description: 'Updated user summary.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the body.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  updateProfile(@CurrentUser() user: RequestUser, @Body() dto: UpdateProfileDTO): Promise<UserSummaryDTO> {
    return this.auth.updateProfile(user.sub, dto);
  }

  @Get('profile')
  @NoPermissionCheck()
  @UseGuards(AccessTokenGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Get the current user's profile and memberships",
    description: 'Returns the authenticated user summary plus all role memberships (platform + per-organization).',
  })
  @ApiOkResponse({ type: ProfileResponseDTO, description: 'Profile + memberships.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  profile(@CurrentUser() user: RequestUser): Promise<ProfileResponseDTO> {
    return this.auth.getProfile(user.sub);
  }

  @Get('useraccess')
  @NoPermissionCheck()
  @UseGuards(AccessTokenGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Get the current user's effective permissions, grouped by scope",
    description: 'Returns one entry per scope (platform + each organization the user belongs to), each with the list of granted PermissionENUM codes. Used by the web UI to gate routes and actions.',
  })
  @ApiOkResponse({ type: UserAccessResponseDTO, description: 'Permission matrix for the current user.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  useraccess(@CurrentUser() user: RequestUser): Promise<UserAccessResponseDTO> {
    return this.auth.getUserAccess(user.sub);
  }
}
