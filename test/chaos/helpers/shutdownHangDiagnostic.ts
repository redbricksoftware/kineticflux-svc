/**
 * TEST TOOLING — names the lifecycle hook that is hanging `app.close()`.
 *
 * The shutdown-side sibling of `bootHangDiagnostic.ts`. SHUTDOWN-DRAIN-HANG's
 * worst failure mode is symmetric with the boot one it mirrors: a hook awaits
 * an unbounded Redis/BullMQ command, nothing rejects, and `close()` simply
 * never returns — a SIGTERM'd pod sits in Terminating until the kill deadline.
 *
 * Instruments THREE hooks (vs. the boot diagnostic's two), because Nest's
 * shutdown sequence has three windows a hang can hide in
 * (`NestApplicationContext.close()`: `callDestroyHook` → `callBeforeShutdownHook`
 * → `dispose` → `callShutdownHook`):
 *  - `onModuleDestroy` (callDestroyHook)
 *  - `beforeApplicationShutdown` (callBeforeShutdownHook)
 *  - `onApplicationShutdown` (callShutdownHook)
 *
 * Usage — instrument AFTER `compile()` and BEFORE `close()`:
 *
 * ```ts
 * const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
 * const app = moduleRef.createNestApplication();
 * await app.init();
 * const tracker = instrumentShutdownHooks(moduleRef);
 * // ... race app.close() against a deadline ...
 * if (timedOut) throw new Error(tracker.reportPending());
 * ```
 */
import type { TestingModule } from '@nestjs/testing';

const INSTRUMENTED_HOOKS = ['onModuleDestroy', 'beforeApplicationShutdown', 'onApplicationShutdown'] as const;
type LifecycleHookName = (typeof INSTRUMENTED_HOOKS)[number];

interface HookRecord {
  provider: string;
  module: string;
  hook: LifecycleHookName;
  startedAt: number;
  settledAt?: number;
}

/** See bootHangDiagnostic.ts — same structural, minimal-surface typing for the same reason. */
interface InstanceWrapperLike {
  instance?: unknown;
}
interface ModuleLike {
  metatype?: { name?: string };
  providers?: Map<unknown, InstanceWrapperLike>;
  controllers?: Map<unknown, InstanceWrapperLike>;
}
interface ContainerLike {
  getModules(): Map<string, ModuleLike>;
}

export interface ShutdownHookTracker {
  readonly instrumentedCount: number;
  pending(): HookRecord[];
  reportPending(): string;
  /** Every hook that STARTED, settled or not, slowest first — for a duration breakdown rather than a hang report. */
  reportDurations(): string;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

/**
 * Wraps every `onModuleDestroy` / `beforeApplicationShutdown` /
 * `onApplicationShutdown` on every instantiated provider and controller.
 * Transparent: forwards `this` and every argument, returns the original's
 * value untouched, re-throws synchronously and asynchronously — timing only.
 */
export function instrumentShutdownHooks(moduleRef: TestingModule): ShutdownHookTracker {
  const container = (moduleRef as unknown as { container?: ContainerLike }).container;
  const records: HookRecord[] = [];
  const alreadyWrapped = new Map<object, Set<LifecycleHookName>>();
  let instrumentedCount = 0;

  for (const [, module] of container?.getModules() ?? new Map<string, ModuleLike>()) {
    const moduleName = module.metatype?.name ?? '(unnamed module)';
    const wrappers = [...(module.providers?.values() ?? []), ...(module.controllers?.values() ?? [])];

    for (const wrapper of wrappers) {
      const instance = wrapper.instance;
      if (typeof instance !== 'object' || instance === null) continue;

      for (const hook of INSTRUMENTED_HOOKS) {
        const holder = instance as unknown as Record<LifecycleHookName, unknown>;
        const original = holder[hook];
        if (typeof original !== 'function') continue;

        const seen = alreadyWrapped.get(instance) ?? new Set<LifecycleHookName>();
        if (seen.has(hook)) continue;
        seen.add(hook);
        alreadyWrapped.set(instance, seen);

        const providerName = instance.constructor?.name ?? '(anonymous provider)';
        const fn = original as (...args: unknown[]) => unknown;

        holder[hook] = function instrumented(this: unknown, ...args: unknown[]): unknown {
          const record: HookRecord = { provider: providerName, module: moduleName, hook, startedAt: Date.now() };
          records.push(record);
          const settle = (): void => {
            record.settledAt = Date.now();
          };

          let result: unknown;
          try {
            result = fn.apply(this, args);
          } catch (err) {
            settle();
            throw err;
          }
          if (!isPromiseLike(result)) {
            settle();
            return result;
          }
          return Promise.resolve(result).then(
            (value) => {
              settle();
              return value;
            },
            (err: unknown) => {
              settle();
              throw err;
            },
          );
        };
        instrumentedCount += 1;
      }
    }
  }

  const pending = (): HookRecord[] => records.filter((r) => r.settledAt === undefined).sort((a, b) => a.startedAt - b.startedAt);

  return {
    instrumentedCount,
    pending,
    reportPending(): string {
      const stuck = pending();
      const header = `app.close() did not settle. ${stuck.length} of ${records.length} started shutdown hooks are STILL RUNNING (${instrumentedCount} instrumented):`;
      if (stuck.length === 0) {
        return `${header}\n  (none — every instrumented hook settled; the delay is elsewhere — module iteration itself, dispose(), or a hook this diagnostic doesn't cover)`;
      }
      const now = Date.now();
      const lines = stuck.map((r) => `  - ${r.provider}.${r.hook}()  [${r.module}]  still running after ${now - r.startedAt}ms`);
      return `${header}\n${lines.join('\n')}`;
    },
    reportDurations(): string {
      const now = Date.now();
      const withDuration = records.map((r) => ({ r, ms: (r.settledAt ?? now) - r.startedAt }));
      withDuration.sort((a, b) => b.ms - a.ms);
      const lines = withDuration.map(({ r, ms }) => `  - ${ms}ms  ${r.provider}.${r.hook}()  [${r.module}]${r.settledAt === undefined ? '  STILL RUNNING' : ''}`);
      return `${records.length} shutdown hooks ran (${instrumentedCount} instrumented), slowest first:\n${lines.join('\n')}`;
    },
  };
}

/**
 * Floor check mirroring `assertInstrumented` in `bootHangDiagnostic.ts` — a
 * broken container walk must fail as a broken walk, not report a clean close.
 */
export function assertShutdownInstrumented(tracker: ShutdownHookTracker, floor = 20): void {
  if (tracker.instrumentedCount < floor) {
    throw new Error(`shutdownHangDiagnostic instrumented only ${tracker.instrumentedCount} shutdown hooks (expected at least ${floor}). ` + `The Nest container walk is broken — fix it before trusting any "still running" report from this helper.`);
  }
}
