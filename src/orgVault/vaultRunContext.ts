import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The run on whose behalf the current call chain reads secrets.
 *
 * After a vault lock, a run that was already in progress may keep using its
 * secrets while everything else is refused (ruling D14). SecretRefService sits
 * several layers below the internal routes that know the run (credential
 * materialisers, token refreshers), so the run travels with the call chain
 * instead of through every vendor's signature. Absent means "not a run": a
 * connection test, a preview, a trigger, a new session. Those are refused.
 */
const storage = new AsyncLocalStorage<string>();

export function readingForRun<T>(flowRunId: string, body: () => Promise<T>): Promise<T> {
  return storage.run(flowRunId, body);
}

export function currentVaultRunId(): string | undefined {
  return storage.getStore();
}
