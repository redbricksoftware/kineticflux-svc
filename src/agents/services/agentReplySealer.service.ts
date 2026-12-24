import { BadRequestException, Injectable } from '@nestjs/common';
import type { AgentSealedReplyDto } from '@kineticflux/shared-dto';
import { AEAD_AES_128_GCM, CipherSuite, DeserializeError, EncapError, KDF_HKDF_SHA256, KEM_DHKEM_X25519_HKDF_SHA256 } from 'hpke';

/** Encrypts a reply so that only the agent that asked for it can read it. */
export abstract class AgentReplySealer {
  /** Without it nothing is sent, and the delivery cannot be turned on. */
  abstract readonly available: boolean;

  /** Refuses a key that nothing can be encrypted for, before any secret is read (svc-1016-03). */
  abstract assertUsable(replyKey: string): Promise<void>;

  /**
   * @param replyKey one-time X25519 key of the agent, base64url
   * @param context what the reply is bound to: the agent opens it with the same text or not at all
   */
  abstract seal(replyKey: string, context: string, plaintext: string): Promise<AgentSealedReplyDto>;
}

/** HPKE (RFC 9180) in base mode. The agent has the same in `reply-opener.ts` of the runner. */
export const agentReplySuite = (kem = KEM_DHKEM_X25519_HKDF_SHA256) => new CipherSuite(kem, KDF_HKDF_SHA256, AEAD_AES_128_GCM);

/** With a new key of its own for every reply. The context goes into the key, as the `info` of the RFC. (D95) */
@Injectable()
export class HpkeAgentReplySealer extends AgentReplySealer {
  readonly available = true;
  private readonly suite = agentReplySuite();

  async assertUsable(replyKey: string): Promise<void> {
    await this.seal(replyKey, '', '');
  }

  async seal(replyKey: string, context: string, plaintext: string): Promise<AgentSealedReplyDto> {
    try {
      const key = await this.suite.DeserializePublicKey(Buffer.from(replyKey, 'base64url'));
      const { encapsulatedSecret, ciphertext } = await this.suite.Seal(key, Buffer.from(plaintext), { info: Buffer.from(context) });
      return { enc: Buffer.from(encapsulatedSecret).toString('base64url'), ciphertext: Buffer.from(ciphertext).toString('base64url') };
    } catch (e) {
      // Not 32 bytes, or a point with which everybody would know the shared secret.
      if (e instanceof DeserializeError || e instanceof EncapError) throw new BadRequestException('replyKey is not a usable X25519 public key');
      throw e;
    }
  }
}
