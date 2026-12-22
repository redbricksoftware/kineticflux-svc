import { ConflictException, Logger } from '@nestjs/common';
import { AssistProviderENUM } from '@kineticflux/shared-dto';

/**
 * How Assist settings change provider without ever pairing one vendor with
 * another vendor's key:
 *
 *  1. Write the new key to a secret of its own. A stored secret never changes vendor.
 *  2. In one transaction, lock the settings row, check it is still the row the
 *     request was prepared against, and switch provider and secret together.
 *  3. Delete the secret that is no longer in use.
 *
 * A crash after step 1 or 2 leaves an unused secret behind, never a wrong pair.
 */

/** The part of a settings row that decides which key goes to which vendor. */
export interface ProviderKey {
  provider: AssistProviderENUM;
  secret: string | null;
}

/** Step 2: `prepared` is what the request was validated against, `locked` the row as it is now. */
export function assertStillPreparedAgainst(prepared: ProviderKey | null, locked: ProviderKey | null): void {
  if (prepared?.provider !== locked?.provider || (prepared?.secret ?? null) !== (locked?.secret ?? null)) {
    throw new ConflictException('The Assist settings were changed at the same time. Reload them and try again.');
  }
}

/** Step 3. Best effort: the settings are already right, so a failure only leaves an unused secret. */
export async function deleteReplacedSecret(logger: Logger, previous: string | null, current: string | null, remove: (secret: string) => Promise<unknown>): Promise<void> {
  if (!previous || previous === current) return;
  await remove(previous).catch((err: unknown) => {
    logger.error(`Assist settings: could not delete the replaced key, it stays behind unused: ${err instanceof Error ? err.message : String(err)}`);
  });
}

/**
 * Clean-up when step 2 failed. A commit can go through and still report an
 * error, so the row is read again: a secret that it points at is kept, and so
 * is one that cannot be checked.
 */
export async function deleteUnusedSecret(logger: Logger, written: string | null, readCurrent: () => Promise<string | null | undefined>, remove: (secret: string) => Promise<unknown>): Promise<void> {
  if (!written) return;
  try {
    if ((await readCurrent()) !== written) await remove(written);
  } catch (err) {
    logger.error(`Assist settings: could not clean up after a failed save, an unused key may stay behind: ${err instanceof Error ? err.message : String(err)}`);
  }
}
