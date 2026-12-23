import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import { createHmac, hkdfSync } from 'node:crypto';
import { decryptSecret, encryptSecret } from '../../pro-service-quote/utils/encrypt-secret.js';
import { bucketKeyForIp } from '../guards/webhook-rate-limit.guard.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';

/** The vendor can be asked to send the token again. */
export const HANDSHAKE_TTL_MS = 60 * 60 * 1000;
/** Newest first, each token once. Many, so that a stranger's handshakes do not take the place of the vendor's. */
export const MAX_HANDSHAKES = 20;
/** Of one sender, so that a stranger only pushes out tokens of their own (svc-1006-04). */
export const MAX_HANDSHAKES_PER_SENDER = 5;

export interface ReceivedHandshake {
  token: string;
  /** ISO 8601 */
  receivedAt: string;
}

const keyOf = (triggerId: string): string => `kf:webhook:handshake:${triggerId}`;

/**
 * The tokens that came in unsigned handshakes (Notion's `verification_token`), until a person
 * confirms one as the signing secret of the trigger (runner-101-02).
 *
 * SECURITY: anybody who knows the address of the trigger can send one. So nothing here verifies a
 * delivery: a token counts only after a person has supplied it through `PUT …/signing-secret`. Never
 * log a token. In Redis they are encrypted, few and short-lived.
 */
@Injectable()
export class WebhookHandshakeService {
  private readonly logger = new Logger(WebhookHandshakeService.name);

  constructor(
    @Inject(IB_REDIS_CLIENT) private readonly redis: Redis,
    private readonly config: ConfigService,
  ) {}

  /** Throws when it could not be kept: then the vendor must not be told that it arrived. */
  async keep(triggerId: string, token: string, sourceIp: string | null): Promise<void> {
    const kept: ReceivedHandshake = { token, receivedAt: new Date().toISOString() };
    const key = keyOf(triggerId);
    // The same token has the same mark, whatever its ciphertext is.
    const mark = createHmac('sha256', this.key()).update(token).digest('hex');
    const sender = createHmac('sha256', this.key())
      .update(sourceIp === null ? '' : bucketKeyForIp(sourceIp))
      .digest('hex');
    await this.redis.eval(KEEP_LUA, 1, key, mark, encryptSecret(JSON.stringify(kept), this.key()), String(MAX_HANDSHAKES), String(HANDSHAKE_TTL_MS), sender, String(MAX_HANDSHAKES_PER_SENDER));
  }

  /** Newest first, each token once. */
  async list(triggerId: string): Promise<ReceivedHandshake[]> {
    const oldest = Date.now() - HANDSHAKE_TTL_MS;
    const handshakes: ReceivedHandshake[] = [];
    for (const blob of await this.redis.lrange(keyOf(triggerId), 0, MAX_HANDSHAKES - 1)) {
      let kept: ReceivedHandshake;
      try {
        kept = JSON.parse(decryptSecret(blob.slice(blob.lastIndexOf('|') + 1), this.key())) as ReceivedHandshake;
      } catch {
        continue; // from before a change of the key
      }
      // Each new one prolongs the life of the whole list.
      if (Date.parse(kept.receivedAt) > oldest) handshakes.push(kept);
    }
    return handshakes;
  }

  /** Not worth an error: they expire by themselves, and none is shown once the trigger has its secret. */
  async forget(triggerId: string): Promise<void> {
    try {
      await this.redis.del(keyOf(triggerId));
    } catch (err) {
      this.logger.warn(`Could not delete the handshakes of trigger ${triggerId}: ${(err as Error).message}`);
    }
  }

  private key(): string {
    return Buffer.from(hkdfSync('sha256', this.config.getOrThrow<string>('JWT_ACCESS_SECRET'), '', 'webhook-handshake', 32)).toString('hex');
  }
}

/** Somebody who sends one token over and over takes one place, not all of them (svc-1006-04). */
const KEEP_LUA = `for _, entry in ipairs(redis.call('LRANGE', KEYS[1], 0, -1)) do
  if string.sub(entry, 1, #ARGV[1] + 1) == ARGV[1] .. '|' then redis.call('LREM', KEYS[1], 0, entry) end
end
redis.call('LPUSH', KEYS[1], ARGV[1] .. '|' .. ARGV[5] .. '|' .. ARGV[2])
local ofSender = 0
for _, entry in ipairs(redis.call('LRANGE', KEYS[1], 0, -1)) do
  if string.find(entry, '|' .. ARGV[5] .. '|', 1, true) then
    ofSender = ofSender + 1
    if ofSender > tonumber(ARGV[6]) then redis.call('LREM', KEYS[1], -1, entry) end
  end
end
redis.call('LTRIM', KEYS[1], 0, tonumber(ARGV[3]) - 1)
return redis.call('PEXPIRE', KEYS[1], ARGV[4])`;
