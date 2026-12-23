import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import { hkdfSync } from 'node:crypto';
import { decryptSecret, encryptSecret } from '../../pro-service-quote/utils/encrypt-secret.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';

/** The vendor can be asked to send the token again. */
export const HANDSHAKE_TTL_MS = 60 * 60 * 1000;
/** Newest first. Several, so that a stranger's handshake does not take the place of the vendor's. */
export const MAX_HANDSHAKES = 5;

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
  async keep(triggerId: string, token: string): Promise<void> {
    const kept: ReceivedHandshake = { token, receivedAt: new Date().toISOString() };
    const key = keyOf(triggerId);
    const results = await this.redis
      .multi()
      .lpush(key, encryptSecret(JSON.stringify(kept), this.key()))
      .ltrim(key, 0, MAX_HANDSHAKES - 1)
      .pexpire(key, HANDSHAKE_TTL_MS)
      .exec();
    const failed = results ? results.find(([err]) => err)?.[0] : new Error('the transaction was discarded');
    if (failed) throw failed;
  }

  /** Newest first, each token once. */
  async list(triggerId: string): Promise<ReceivedHandshake[]> {
    const oldest = Date.now() - HANDSHAKE_TTL_MS;
    const byToken = new Map<string, ReceivedHandshake>();
    for (const blob of await this.redis.lrange(keyOf(triggerId), 0, MAX_HANDSHAKES - 1)) {
      let kept: ReceivedHandshake;
      try {
        kept = JSON.parse(decryptSecret(blob, this.key())) as ReceivedHandshake;
      } catch {
        continue; // from before a change of the key
      }
      // Each new one prolongs the life of the whole list.
      if (Date.parse(kept.receivedAt) > oldest && !byToken.has(kept.token)) byToken.set(kept.token, kept);
    }
    return [...byToken.values()];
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
