import { SignatureStrategyENUM } from '@kineticflux/shared-dto';

/** Sub-result of `verify()` carrying enough detail for the audit log. */
export type VerifyResult =
  | { ok: true; reason?: 'NO_SIGNATURE_STRATEGY' }
  | { ok: false; reason: 'SIGNATURE_INVALID' | 'REPLAY_WINDOW_EXPIRED' };

export interface VerifyArgs {
  /** Plaintext signing secret resolved from Vault. May be empty for `NONE`. */
  secret: string;
  /** Raw request body bytes. NEVER pre-parsed — signature is over bytes. */
  rawBody: Buffer;
  /** Request headers (lowercased keys). */
  headers: Record<string, string>;
  /** Optional header carrying the request timestamp; null disables replay check. */
  timestampHeader: string | null;
  /** Replay window in seconds (defaults checked by caller). */
  replayWindowSeconds: number;
  /** Signature header name. */
  signatureHeader: string;
  /** Time provider — injected for testability. */
  now?: () => number;
}

export interface SignatureStrategy {
  readonly id: SignatureStrategyENUM;
  verify(args: VerifyArgs): VerifyResult;
}
