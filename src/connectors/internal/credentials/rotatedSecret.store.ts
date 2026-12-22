import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { hkdfSync } from 'node:crypto';
import { aesGcmDecrypt, aesGcmEncrypt, packAesGcm, unpackAesGcm } from '../../../orgVault/utils/aesGcm.util.js';
import { IB_REDIS_CLIENT } from '../../../runEvents/services/runEvents.service.js';
import { SecretRefService, SecretValueSupersededException } from '../../../secretRefs/services/secretRef.service.js';
import type { StillLeased } from './refreshLease.service.js';

const KEY_PREFIX = process.env['KF_ROTATED_SECRET_KEY_PREFIX'] ?? 'kf:connector:rotated-secret:';
/** Long enough for a connection that is used once a week. */
const KEEP_SEC = 8 * 24 * 60 * 60;
/** Delete a copy only while it is still this one (svc-921-05). */
const DELETE_IF_SAME = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;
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
 * The name of the key is made from that value too, so a server that is late, and still
 * works from an older value, cannot replace the copy of a newer one.
 * Call `save` and `latest` with the refresh lease held.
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
   *
   * After the lease has passed to another server, which may have redeemed the token
   * after this one, this value is only kept, for the case that the other server did
   * not renew: it is void if it did (svc-915-02). `replaces` covers the time between
   * the question about the lease and the write.
   */
  async save(organizationId: string, secretRefId: string, stored: string, value: string, actor: string, stillLeased: StillLeased): Promise<string> {
    const kept = await this.keep(secretRefId, stored, value, await stillLeased());
    for (let attempt = 0; ; attempt += 1) {
      if (!(await stillLeased())) {
        this.logger.warn(`Renewed token of SecretRef ${secretRefId} not written to the vault: another server has taken over`);
        const now = await this.secretRefService.resolve(organizationId, secretRefId, actor).catch(() => stored);
        return now === stored ? value : now;
      }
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
    if (kept) await this.drop(kept);
    return value;
  }

  /**
   * The value to use for a secret: `stored`, or a newer one that has not reached the vault
   * yet. That one is stored now if possible; `stored` in the answer is what the vault has then.
   */
  async latest(organizationId: string, secretRefId: string, stored: string, stillLeased: StillLeased): Promise<{ value: string; stored: string }> {
    const kept = await this.find(secretRefId, stored);
    if (!kept || !(await stillLeased())) return { value: kept?.value ?? stored, stored };
    const { value } = kept;
    try {
      await this.secretRefService.update(organizationId, secretRefId, { value, replaces: stored }, 'system-oauth-refresh');
      await this.drop(kept);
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

  /** Like `latest`, but only reads. */
  async newest(secretRefId: string, stored: string): Promise<string> {
    return (await this.find(secretRefId, stored))?.value ?? stored;
  }

  /** The value that was made from `stored` and has not reached the vault yet. */
  private async find(secretRefId: string, stored: string): Promise<(KeptCopy & { value: string }) | undefined> {
    // The second one is where earlier versions of svc have kept it.
    const keys = [keyNameFrom(secretRefId, stored), KEY_PREFIX + secretRefId];
    const copies = await this.redis.mget(...keys).catch(() => []);
    for (const [i, key] of keys.entries()) {
      const copy = copies[i];
      if (!copy) continue;
      try {
        return { key, copy, value: aesGcmDecrypt(unpackAesGcm(copy), keyFrom(secretRefId, stored)).toString('utf8') };
      } catch {
        // The vault has another value than the one this replaced: it was stored after all, or changed since.
      }
    }
    return undefined;
  }

  /** Without `replace`, a copy that another server has made from the same value stays. */
  private async keep(secretRefId: string, stored: string, value: string, replace: boolean): Promise<KeptCopy | undefined> {
    const kept = { key: keyNameFrom(secretRefId, stored), copy: packAesGcm(aesGcmEncrypt(Buffer.from(value, 'utf8'), keyFrom(secretRefId, stored))) };
    try {
      if (replace) await this.redis.set(kept.key, kept.copy, 'EX', KEEP_SEC);
      else await this.redis.set(kept.key, kept.copy, 'EX', KEEP_SEC, 'NX');
      return kept;
    } catch (err) {
      this.logger.warn(`Renewed token of SecretRef ${secretRefId} could not be kept in Redis: ${(err as Error).message}`);
      return undefined;
    }
  }

  private async drop({ key, copy }: KeptCopy): Promise<void> {
    // A copy that stays behind is harmless: it no longer decrypts.
    await this.redis.eval(DELETE_IF_SAME, 1, key, copy).catch(() => undefined);
  }
}

interface KeptCopy {
  key: string;
  copy: string;
}

function keyNameFrom(secretRefId: string, stored: string): string {
  return `${KEY_PREFIX}${secretRefId}:${Buffer.from(hkdfSync('sha256', stored, secretRefId, 'kf-rotated-secret-key', 16)).toString('hex')}`;
}

function keyFrom(secretRefId: string, stored: string): Buffer {
  return Buffer.from(hkdfSync('sha256', stored, secretRefId, 'kf-rotated-secret', 32));
}
