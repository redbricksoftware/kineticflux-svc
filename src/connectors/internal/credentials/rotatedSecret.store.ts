import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { hkdfSync } from 'node:crypto';
import { aesGcmDecrypt, aesGcmEncrypt, packAesGcm, unpackAesGcm } from '../../../orgVault/utils/aesGcm.util.js';
import { IB_REDIS_CLIENT } from '../../../runEvents/services/runEvents.service.js';
import { SecretRefService, SecretValueSupersededException } from '../../../secretRefs/services/secretRef.service.js';

const KEY_PREFIX = process.env['KF_ROTATED_SECRET_KEY_PREFIX'] ?? 'kf:connector:rotated-secret:';
/** Long enough for a connection that is used once a week. */
const KEEP_SEC = 8 * 24 * 60 * 60;
const RETRY_DELAYS_MS = [250, 1_000];

/**
 * Writes renewed OAuth tokens back to the vault without losing them when that fails.
 *
 * A vendor that rotates refresh tokens has already replaced the old one when it answers,
 * so the new pair exists nowhere else. It goes to Redis first, then to the vault, and is
 * taken from Redis at the next use when the vault did not get it.
 *
 * The copy in Redis is encrypted with a key made from the value it replaces: only who can
 * read the vault can read it, and it is void as soon as the vault has another value.
 * Call both methods with the refresh lease held.
 */
@Injectable()
export class RotatedSecretStore {
  private readonly logger = new Logger(RotatedSecretStore.name);

  constructor(
    @Inject(IB_REDIS_CLIENT) private readonly redis: Redis,
    private readonly secretRefService: SecretRefService,
  ) {}

  /**
   * `stored` is the value `value` was made from. Returns the value to use: a newer
   * one, when another server has renewed the token again since then (svc-919-02).
   * Throws only when the new value could not be kept anywhere.
   */
  async save(organizationId: string, secretRefId: string, stored: string, value: string, actor: string): Promise<string> {
    const kept = await this.keep(secretRefId, stored, value);
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.secretRefService.update(organizationId, secretRefId, { value, replaces: stored }, actor);
        break;
      } catch (err) {
        if (err instanceof SecretValueSupersededException) return this.secretRefService.resolve(organizationId, secretRefId, actor);
        if (attempt < RETRY_DELAYS_MS.length) {
          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
          continue;
        }
        if (!kept) throw err;
        this.logger.error(`Renewed token of SecretRef ${secretRefId} could not be stored in the vault; it is kept in Redis and stored at the next use: ${(err as Error).message}`);
        return value;
      }
    }
    if (kept) await this.drop(secretRefId);
    return value;
  }

  /**
   * The value to use for a secret: `stored`, or a newer one that has not reached the vault
   * yet. That one is stored now if possible; `stored` in the answer is what the vault has then.
   */
  async latest(organizationId: string, secretRefId: string, stored: string): Promise<{ value: string; stored: string }> {
    let kept: string | null;
    try {
      kept = await this.redis.get(KEY_PREFIX + secretRefId);
    } catch {
      kept = null;
    }
    if (!kept) return { value: stored, stored };

    let value: string;
    try {
      value = aesGcmDecrypt(unpackAesGcm(kept), keyFrom(secretRefId, stored)).toString('utf8');
    } catch {
      // The vault has another value than the one this replaced: it was stored after all, or changed since.
      return { value: stored, stored };
    }
    try {
      await this.secretRefService.update(organizationId, secretRefId, { value, replaces: stored }, 'system-oauth-refresh');
      await this.drop(secretRefId);
      return { value, stored: value };
    } catch (err) {
      if (err instanceof SecretValueSupersededException) {
        const newer = await this.secretRefService.resolve(organizationId, secretRefId, 'system-oauth-refresh');
        return { value: newer, stored: newer };
      }
      this.logger.warn(`Renewed token of SecretRef ${secretRefId} still cannot be stored in the vault: ${(err as Error).message}`);
    }
    return { value, stored };
  }

  private async keep(secretRefId: string, stored: string, value: string): Promise<boolean> {
    try {
      await this.redis.set(KEY_PREFIX + secretRefId, packAesGcm(aesGcmEncrypt(Buffer.from(value, 'utf8'), keyFrom(secretRefId, stored))), 'EX', KEEP_SEC);
      return true;
    } catch (err) {
      this.logger.warn(`Renewed token of SecretRef ${secretRefId} could not be kept in Redis: ${(err as Error).message}`);
      return false;
    }
  }

  private async drop(secretRefId: string): Promise<void> {
    // A copy that stays behind is harmless: it no longer decrypts.
    await this.redis.del(KEY_PREFIX + secretRefId).catch(() => undefined);
  }
}

function keyFrom(secretRefId: string, stored: string): Buffer {
  return Buffer.from(hkdfSync('sha256', stored, secretRefId, 'kf-rotated-secret', 32));
}
