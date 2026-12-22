import * as bcrypt from 'bcrypt';
import { randomUUID } from 'node:crypto';

const CODE_BCRYPT_ROUNDS = 12;

export interface PasswordLinkCode {
  /** Goes into the emailed link and nowhere else. */
  plaintext: string;
  /** What is stored on the user. A new code replaces the previous one. */
  stored: { passwordResetCodeHash: string; passwordResetCodeExpiresAt: Date };
}

/** The one-time code behind a link to set a password. `AuthService.confirmPasswordReset` consumes it. */
export async function newPasswordLinkCode(ttlMs: number): Promise<PasswordLinkCode> {
  const plaintext = randomUUID();
  const passwordResetCodeHash = await bcrypt.hash(plaintext, CODE_BCRYPT_ROUNDS);
  return { plaintext, stored: { passwordResetCodeHash, passwordResetCodeExpiresAt: new Date(Date.now() + ttlMs) } };
}

/**
 * The page asks for the password and sends it with POST. Opening the link, as a mail scanner does, uses nothing up.
 * The code is in the fragment, which a browser sends to no server, so it is in no access log.
 */
export function passwordLinkUrl(webBaseUrl: string, userId: string, code: PasswordLinkCode): string {
  return `${webBaseUrl}/reset#token=${userId}.${code.plaintext}`;
}
