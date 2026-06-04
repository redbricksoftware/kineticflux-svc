import { AsyncLocalStorage } from 'node:async_hooks';

export interface ImpersonationContext {
  readonly sessionId: string;
  readonly adminUserId: string;
  readonly effectiveUserId: string;
  readonly effectiveOrgId: string;
}

const storage = new AsyncLocalStorage<ImpersonationContext>();

export function withImpersonationContext<T>(ctx: ImpersonationContext, fn: () => Promise<T>): Promise<T> {
  return storage.run(ctx, fn);
}

/**
 * Synchronous variant for Express middleware: enters the ALS scope and runs the
 * (synchronous) callback — typically `() => next()`. The whole downstream
 * handler chain runs inside this scope, so the platform audit/event listeners
 * (which fire synchronously within the request's `events.emit(...)`) inherit the
 * impersonation context. Using `storage.run` directly — rather than wrapping
 * `next()` in a throwaway Promise that resolves immediately — keeps the scope
 * alive for the natural duration of the request instead of unwinding on the
 * next microtask. (svc-auth-rbac-4)
 */
export function runWithImpersonationContext(ctx: ImpersonationContext, run: () => void): void {
  storage.run(ctx, run);
}

export function getImpersonationContext(): ImpersonationContext | undefined {
  return storage.getStore();
}

export function isInImpersonationContext(): boolean {
  return storage.getStore() !== undefined;
}
