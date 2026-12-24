import type { Logger } from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import { StringUtil } from '../../utils/string.util.js';

const WARN_EVERY_MS = 60_000;

/**
 * The shared secret of an internal channel. To change it without an outage, svc also takes
 * `<name>_PREVIOUS` while that is set: svc first with both, then the callers with the new
 * one, then remove the previous one from svc. (006-03)
 */
export class InternalToken {
  private warnedAt = 0;

  constructor(
    private readonly name: 'SVC_INTERNAL_TOKEN' | 'NOTIFY_INTERNAL_TOKEN' | 'SSE_GATEWAY_INTERNAL_TOKEN',
    private readonly logger: Logger,
  ) {}

  /** The previous token alone is not enough: then the new one was forgotten. */
  isConfigured(): boolean {
    return !StringUtil.isUndefinedOrBlank(process.env[this.name]);
  }

  /** Which of the two it is. The signature of the request must be checked with the same one. */
  match(token: string): 'current' | 'previous' | null {
    const current = same(token, process.env[this.name]);
    const previous = same(token, process.env[`${this.name}_PREVIOUS`]);
    return current ? 'current' : previous ? 'previous' : null;
  }

  /** The callers call all the time, so one line a minute is enough to see that some still need the new token. */
  warnOfPrevious(ip: string | undefined): void {
    if (Date.now() - this.warnedAt < WARN_EVERY_MS) return;
    this.warnedAt = Date.now();
    this.logger.warn(`A caller (${ip ?? 'unknown'}) still uses ${this.name}_PREVIOUS. Remove it only when this line no longer appears`);
  }
}

function same(token: string, expected: string | undefined): boolean {
  if (StringUtil.isUndefinedOrBlank(expected)) return false;
  const a = Buffer.from(token);
  const b = Buffer.from(expected as string);
  return a.length === b.length && timingSafeEqual(a, b);
}
