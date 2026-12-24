import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SRC_ROOT = new URL('../../', import.meta.url).pathname;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (entry.endsWith('.controller.ts')) out.push(full);
  }
  return out;
}

/**
 * RES-SVC-12 drift gate.
 *
 * The internal plane's abuse control is the shared secret + v2 HMAC + the
 * nonce-replay check — not the global ThrottlerGuard, whose limit is sized for
 * browsers. Leaving a runner-facing controller inside that budget means a
 * recovery storm of retries gets 429'd at exactly the moment svc most needs to
 * accept them, and BullMQ-driven retries are precisely the traffic shape that
 * produces such a storm.
 *
 * Twelve controllers were swept; this is what stops the thirteenth from being
 * added without the decorator. It scans source rather than metadata because a
 * missing decorator has no runtime symbol to introspect.
 */
describe('internal controllers skip the global throttler (RES-SVC-12)', () => {
  it('every controller behind an internal guard carries @SkipThrottle()', () => {
    const missing: string[] = [];
    let guarded = 0;

    for (const file of walk(SRC_ROOT)) {
      const src = readFileSync(file, 'utf-8');
      // Class-level internal auth. AgentBearerGuard is deliberately excluded:
      // on-prem agents are a different trust model with per-agent credentials,
      // and rate-limiting them is a live control, not an accident.
      if (!/UseGuards\((?:[^)]*\b)?(?:InternalRunnerGuard|NotifyInternalGuard|SseGatewayInternalGuard)\b/.test(src)) continue;
      guarded += 1;
      if (!src.includes('@SkipThrottle()')) missing.push(file.replace(SRC_ROOT, 'src/'));
    }

    expect(missing).toEqual([]);
    // Negative control: if the guard-detection regex ever stops matching, the
    // assertion above passes vacuously against an empty set.
    expect(guarded).toBeGreaterThanOrEqual(12);
  });
});
