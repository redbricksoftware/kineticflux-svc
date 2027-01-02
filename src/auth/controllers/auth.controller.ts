import { Body, Controller, Get, HttpCode, HttpStatus, Patch, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiBearerAuth, ApiCookieAuth, ApiNoContentResponse, ApiOkResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { CookieOptions, Request, Response } from 'express';
import { ChangePasswordDTO, LoginDTO, LoginResponseDTO, PasswordResetConfirmDTO, PasswordResetRequestDTO, ProfileResponseDTO, UpdateProfileDTO, UserAccessResponseDTO, UserSummaryDTO } from '@kineticflux/shared-dto';
import { CurrentUser } from '../decorators/user.decorator.js';
import type { RequestUser } from '../decorators/user.decorator.js';
import { NoPermissionCheck } from '../decorators/permissions.decorator.js';
import { Public } from '../decorators/public.decorator.js';
import { AllowedDuringPasswordChange } from '../decorators/allowedDuringPasswordChange.decorator.js';
import { AccessTokenGuard } from '../guards/accessToken.guard.js';
import { LoginUsernameThrottleGuard } from '../guards/login-username-throttle.guard.js';
import { RefreshUserThrottleGuard } from '../guards/refresh-user-throttle.guard.js';
import { RefreshTokenGuard } from '../guards/refreshToken.guard.js';
import { AuthService, BuiltSession } from '../services/auth.service.js';
import { getPublicBaseUrl } from '../../oauth/oauth.config.js';
import { countLocallyWithoutRedis } from '../../shared/throttlerRedisStorage.js';
import { extractFromCookie, REFRESH_COOKIE_NAME, type RefreshTokenPayload } from '../strategies/refreshToken.strategy.js';

// SECURITY (audit C2): tight rate limit on credential-handling routes.
// 10 requests / minute / IP across login, change-password,
// password-reset. The global ThrottlerModule registration in AppModule ships
// a 300/min default for everything else. This is IP-based; a per-username
// layer is a follow-up.
const AUTH_THROTTLE = { default: { ttl: 60_000, limit: 10 } } as const;
/** Sign-in and session refresh keep working while Redis is down, with the same limit counted by each server (D42). */
const LOGIN_THROTTLE = { default: { ...AUTH_THROTTLE.default, generateKey: countLocallyWithoutRedis } };
/** Per address, which many people can share. RefreshUserThrottleGuard limits each person. */
const REFRESH_THROTTLE = { default: { ttl: 60_000, limit: 300, generateKey: countLocallyWithoutRedis } };

/**
 * True when the inbound request reached us over HTTPS. Trusts ONLY `req.secure`,
 * which Express derives from the leftmost trusted `X-Forwarded-Proto` according
 * to the validated `trust proxy` setting (configured from TRUST_PROXY in
 * main.ts). We deliberately do NOT read `X-Forwarded-Proto` directly
 * (svc-auth-rbac-10): a direct header read bypasses the `trust proxy` allowlist
 * and would let a client over plain HTTP spoof `X-Forwarded-Proto: https` to
 * flip the cookie's Secure flag. This is request-driven, NOT NODE_ENV-driven, so
 * the refresh cookie is marked Secure in EVERY https-served environment
 * (staging, prod, preview) and left non-Secure only on genuine plain-http
 * requests (local dev).
 */
export function isHttpsRequest(req: Request): boolean {
  return req.secure;
}

/** As the browser sees it: a web server in front may pass svc only what is below a path, such as /api. */
function refreshCookiePath(): string {
  return `${new URL(getPublicBaseUrl()).pathname.replace(/\/+$/, '')}/auth`;
}

function refreshCookieOptions(maxAgeMs: number, req: Request): CookieOptions {
  return {
    httpOnly: true,
    // SECURITY (audit svc-M1): 'strict' blocks the cookie on any cross-site
    // navigation or fetch, including top-level GET. The web app is served from
    // the same origin (or a sibling subdomain via cross-site cookies), so the
    // login UX is unaffected. DO NOT weaken — paired with strict CORS this is
    // the CSRF defense (CLAUDE.md).
    sameSite: 'strict',
    // SECURITY (W10): mark Secure whenever the request itself arrived over
    // HTTPS, derived from the request protocol (req.secure / X-Forwarded-Proto)
    // rather than a NODE_ENV allowlist. A NODE_ENV gate silently dropped Secure
    // for any https env that wasn't on the list; gating on the actual protocol
    // is correct in every environment and can't drift.
    secure: isHttpsRequest(req),
    path: refreshCookiePath(),
    maxAge: maxAgeMs,
  };
}

export function setRefreshCookie(res: Response, req: Request, session: BuiltSession): void {
  res.cookie(REFRESH_COOKIE_NAME, session.refreshToken, refreshCookieOptions(session.refreshMaxAgeMs, req));
}

function clearRefreshCookie(res: Response): void {
  // Match the original Path so the browser actually clears the cookie.
  res.clearCookie(REFRESH_COOKIE_NAME, { path: refreshCookiePath() });
}

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('login')
  @Public()
  @UseGuards(LoginUsernameThrottleGuard)
  @Throttle(LOGIN_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Log in with email and password',
    description:
      'Public — no auth. Verifies credentials and issues an access token in the body plus a HttpOnly refresh-token cookie scoped to /auth. Use the access token as `Authorization: Bearer <token>` (or rely on the refresh cookie + /auth/refresh_token).',
  })
  @ApiOkResponse({ type: LoginResponseDTO, description: 'Authenticated; refresh cookie set.' })
  @ApiUnauthorizedResponse({ description: 'Invalid credentials or inactive account.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the body.' })
  async login(@Body() dto: LoginDTO, @Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<LoginResponseDTO> {
    const session = await this.auth.login(dto, extractFromCookie(req));
    setRefreshCookie(res, req, session);
    return session.response;
  }

  @Post('refresh_token')
  @Public()
  @Throttle(REFRESH_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @UseGuards(RefreshTokenGuard, RefreshUserThrottleGuard)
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
    user: { payload: RefreshTokenPayload },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<LoginResponseDTO> {
    // RefreshTokenStrategy.validate ALWAYS returns { payload, rawToken } (it is the
    // sole strategy guarding this route via RefreshTokenGuard → 'jwt-refresh'),
    // so the param is exactly that single shape — no dual-shape narrowing needed.
    const { payload } = user;
    const session = await this.auth.refresh(payload);
    setRefreshCookie(res, req, session);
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
    user: { payload: RefreshTokenPayload },
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    // Same single { payload, rawToken } shape from RefreshTokenStrategy.validate.
    const { payload } = user;
    await this.auth.logout(payload);
    clearRefreshCookie(res);
  }

  @Post('change-password')
  @NoPermissionCheck()
  @AllowedDuringPasswordChange()
  @Throttle(AUTH_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @UseGuards(AccessTokenGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Change the current user's password",
    description: 'Verifies the supplied old password and updates to the new one. Bumps tokenVersion (invalidating all other sessions), clears mustChangePassword, and returns a fresh session for the caller (rotated refresh cookie + new access token).',
  })
  @ApiOkResponse({ type: LoginResponseDTO, description: 'Password changed; fresh session issued; other sessions invalidated.' })
  @ApiBadRequestResponse({ description: 'Validation failure or password-strength rejection.' })
  @ApiUnauthorizedResponse({ description: 'Missing/invalid access token or old password mismatch.' })
  async changePassword(@CurrentUser() user: RequestUser, @Body() dto: ChangePasswordDTO, @Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<LoginResponseDTO> {
    const session = await this.auth.changePassword(user.sub, dto);
    setRefreshCookie(res, req, session);
    return session.response;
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
  @AllowedDuringPasswordChange()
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
  @AllowedDuringPasswordChange()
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
