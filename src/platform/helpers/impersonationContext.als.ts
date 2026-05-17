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

export function getImpersonationContext(): ImpersonationContext | undefined {
  return storage.getStore();
}

export function isInImpersonationContext(): boolean {
  return storage.getStore() !== undefined;
}
