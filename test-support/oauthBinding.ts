import { createHash } from 'node:crypto';
import type { Request } from 'express';

/**
 * A plain-http request from the browser that started the flows with these
 * states: it carries the cookie each /start would have set (svc-038-01).
 */
export function requestFromStartingBrowser(...states: string[]): Request {
  const cookies: Record<string, string> = {};
  for (const state of states) {
    const value = createHash('sha256').update(state).digest('hex');
    cookies[`kf_oauth_${value.slice(0, 16)}`] = value;
  }
  return { secure: false, cookies } as unknown as Request;
}
