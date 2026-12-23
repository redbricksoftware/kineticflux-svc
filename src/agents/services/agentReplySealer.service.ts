import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { AgentSealedReplyDto } from '@kineticflux/shared-dto';

/** Encrypts a reply so that only the agent that asked for it can read it. */
export abstract class AgentReplySealer {
  /** Without it nothing is sent, and the delivery cannot be turned on. */
  abstract readonly available: boolean;

  /**
   * @param replyKey one-time X25519 key of the agent, base64url
   * @param context what the reply is bound to: the agent opens it with the same text or not at all
   */
  abstract seal(replyKey: string, context: string, plaintext: string): Promise<AgentSealedReplyDto>;
}

/** Until the implementation of HPKE (RFC 9180) is approved (D95). */
@Injectable()
export class NoAgentReplySealer extends AgentReplySealer {
  readonly available = false;

  seal(): Promise<never> {
    return Promise.reject(new ServiceUnavailableException('Replies to agents cannot be encrypted yet'));
  }
}
