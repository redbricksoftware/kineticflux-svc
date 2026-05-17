import { AsyncLocalStorage } from 'node:async_hooks';

export interface PlatformContext {
  readonly actorUserId: string;
  readonly actorRole: 'PLATFORM_ADMIN' | 'SUPER_ADMIN';
}

const storage = new AsyncLocalStorage<PlatformContext>();

export function withPlatformContext<T>(ctx: PlatformContext, fn: () => Promise<T>): Promise<T> {
  return storage.run(ctx, fn);
}

export function getPlatformContext(): PlatformContext | undefined {
  return storage.getStore();
}

export function isInPlatformContext(): boolean {
  return storage.getStore() !== undefined;
}
