import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

export const MAX_USERNAME_TRACKER_LEN = 256;

/**
 * Per-username throttle for POST /auth/login. Combine with the IP-based
 * default — Nest evaluates each guard in @UseGuards independently, so the
 * route gets BOTH limits (whichever trips first wins).
 *
 * Why: distributed credential brute-force can spread login attempts across
 * a botnet, defeating per-IP throttles. Keying by username closes that gap.
 *
 * getTracker signature: (req: Record<string, any>) => Promise<string>
 * — single argument, no context param (as of @nestjs/throttler v6).
 */
@Injectable()
export class LoginUsernameThrottleGuard extends ThrottlerGuard {
  protected async getTracker(req: Record<string, any>): Promise<string> {
    const raw = (req.body as { emailOrUserName?: unknown } | undefined)
      ?.emailOrUserName;
    if (typeof raw === 'string' && raw.trim().length > 0) {
      const normalized = raw.trim().toLowerCase().slice(0, MAX_USERNAME_TRACKER_LEN);
      return `user:${normalized}`;
    }
    return `ip:${(req.ip as string | undefined) ?? 'unknown'}`;
  }
}
