/**
 * TEST TOOLING — names the lifecycle hook that is hanging `app.init()`.
 *
 * The worst svc failure mode this tier pins is a boot that never completes: a
 * hook awaits an unbounded Redis command, `maxRetriesPerRequest: null` means the
 * offline queue never flushes an error, so nothing rejects, nothing is logged,
 * and the HTTP port is simply never bound. RES-SVC-2 fixed two of those
 * (`XGROUP CREATE`); `a70926e3` fixed two more that the first sweep missed
 * (`RateLimitAlertSubscriberService.onModuleInit`,
 * `TriggerPollScheduler.onApplicationBootstrap`).
 *
 * Finding those took wrapping every lifecycle hook in the instantiated graph and
 * asking which ones had started but never settled. Without that, a hung boot
 * gives you one bit of information — `init()` did not return — and you go
 * looking by hand through every provider in the app.
 *
 * So the diagnostic ships as tooling rather than staying in a scratch file: the
 * next boot-hang regression should NAME ITSELF in the failure output instead of
 * being rediscovered from scratch.
 *
 * Usage — instrument AFTER `compile()` (which is what instantiates the
 * providers) and BEFORE `init()`:
 *
 * ```ts
 * const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
 * const tracker = instrumentLifecycleHooks(moduleRef);
 * const app = moduleRef.createNestApplication();
 * // ... race app.init() against a deadline ...
 * if (timedOut) throw new Error(tracker.reportPending());
 * ```
 */
import type { TestingModule } from '@nestjs/testing';

/** The two hooks Nest awaits INSIDE `app.init()`, i.e. before `listen()` binds. */
const INSTRUMENTED_HOOKS = ['onModuleInit', 'onApplicationBootstrap'] as const;
type LifecycleHookName = (typeof INSTRUMENTED_HOOKS)[number];

interface HookRecord {
  provider: string;
  module: string;
  hook: LifecycleHookName;
  startedAt: number;
  settledAt?: number;
}

/**
 * Nest exposes none of this on a public type, so the container walk is typed
 * structurally against what it actually returns. Deliberately minimal: the less
 * of Nest's internals this names, the less of it can drift underneath us. If a
 * future Nest reshapes these, `instrumentedCount` drops to 0 and the caller's
 * floor assertion fails loudly — see `assertInstrumented`.
 */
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

export interface LifecycleHookTracker {
  /** How many hooks were successfully wrapped. Zero means the walk found nothing. */
  readonly instrumentedCount: number;
  /** Hooks that started and never settled, oldest first. */
  pending(): HookRecord[];
  /** Human-readable report naming the still-running hooks, for a failure message. */
  reportPending(): string;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

/**
 * Wraps every `onModuleInit` / `onApplicationBootstrap` on every instantiated
 * provider and controller, recording when each starts and settles.
 *
 * The wrapper is transparent: it forwards `this` and every argument, returns the
 * original's value untouched, and re-throws synchronously and asynchronously.
 * It records timing only — a hook whose behaviour changed under instrumentation
 * would make the diagnostic lie about the very thing it exists to measure.
 */
export function instrumentLifecycleHooks(moduleRef: TestingModule): LifecycleHookTracker {
  const container = (moduleRef as unknown as { container?: ContainerLike }).container;
  const records: HookRecord[] = [];
  // The same singleton is reachable from several modules; wrap each hook once.
  const alreadyWrapped = new Map<object, Set<LifecycleHookName>>();
  let instrumentedCount = 0;

  for (const [, module] of container?.getModules() ?? new Map<string, ModuleLike>()) {
    const moduleName = module.metatype?.name ?? '(unnamed module)';
    const wrappers = [...(module.providers?.values() ?? []), ...(module.controllers?.values() ?? [])];

    for (const wrapper of wrappers) {
      const instance = wrapper.instance;
      // Transient/request-scoped and value providers have no instantiated
      // object to patch; there is no boot hook to hang in them either.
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
      const header = `app.init() did not settle. ${stuck.length} of ${records.length} started lifecycle hooks are STILL RUNNING (${instrumentedCount} instrumented):`;
      if (stuck.length === 0) {
        return `${header}\n  (none — the hang is NOT in a lifecycle hook; look at module construction, a DI cycle, or listen() itself)`;
      }
      const now = Date.now();
      const lines = stuck.map((r) => `  - ${r.provider}.${r.hook}()  [${r.module}]  still running after ${now - r.startedAt}ms`);
      return `${header}\n${lines.join('\n')}`;
    },
  };
}

/**
 * Floor check that the container walk actually found the graph.
 *
 * Without this the diagnostic fails OPEN in the worst way: if Nest reshapes its
 * internals, `instrumentLifecycleHooks` silently wraps nothing, and a genuine
 * boot hang then reports "0 hooks still running" — which reads as evidence the
 * hang is elsewhere. Assert a floor so a broken walk fails as a broken walk.
 *
 * svc had 37 lifecycle-hook declarations at the time of writing; the floor is
 * set well below that so ordinary growth or pruning never trips it.
 */
export function assertInstrumented(tracker: LifecycleHookTracker, floor = 20): void {
  if (tracker.instrumentedCount < floor) {
    throw new Error(`bootHangDiagnostic instrumented only ${tracker.instrumentedCount} lifecycle hooks (expected at least ${floor}). ` + `The Nest container walk is broken — fix it before trusting any "still running" report from this helper.`);
  }
}
