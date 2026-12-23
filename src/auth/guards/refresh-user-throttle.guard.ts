import { Injectable } from '@nestjs/common';
import { ThrottlerGuard, type ThrottlerRequest } from '@nestjs/throttler';
import type { RefreshTokenPayload } from '../strategies/refreshToken.strategy.js';

/** For all devices and tabs of one person together. */
const REFRESHES_PER_WINDOW = 30;

/**
 * Per-person throttle for POST /auth/refresh_token. List it after RefreshTokenGuard,
 * which puts the subject of the verified cookie on the request: nobody can use up the
 * limit of somebody else. The limit per address on the route is a high one, because a
 * whole office can share an address. (svc-018-05)
 */
@Injectable()
export class RefreshUserThrottleGuard extends ThrottlerGuard {
  protected handleRequest(props: ThrottlerRequest): Promise<boolean> {
    const getTracker = (req: Record<string, unknown>): string => `user:${(req.user as { payload: RefreshTokenPayload }).payload.sub}`;
    return super.handleRequest({ ...props, limit: REFRESHES_PER_WINDOW, getTracker });
  }
}
