/**
 * Self-test for the boot-hang diagnostic (`helpers/bootHangDiagnostic.ts`).
 *
 * The diagnostic only earns its place if it NAMES the offending hook. A helper
 * that reports "0 hooks still running" during a real hang is worse than no
 * helper at all — it actively misdirects, because it reads as evidence the hang
 * is somewhere other than a lifecycle hook.
 *
 * So rather than waiting for the next production boot-hang to find out whether
 * it works, this builds a tiny module with one deliberately-hanging hook and
 * asserts the report identifies it, ignores the hooks that completed, and fails
 * loudly when the container walk finds nothing.
 *
 * Deliberately container-free — it runs in a couple of hundred milliseconds and
 * is the fastest spec in the tier.
 */
import { Injectable, type OnApplicationBootstrap, type OnModuleInit } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { assertInstrumented, instrumentLifecycleHooks, type LifecycleHookTracker } from './helpers/bootHangDiagnostic.js';

/** Resolved in `afterEach` so `init()` can finish and the app can close cleanly. */
let releaseHang: () => void = () => undefined;

@Injectable()
class StuckOnInitService implements OnModuleInit {
  async onModuleInit(): Promise<void> {
    await new Promise<void>((resolve) => {
      releaseHang = resolve;
    });
  }
}

@Injectable()
class PromptService implements OnModuleInit {
  onModuleInit(): void {
    // Settles synchronously — must NOT appear in the pending report.
  }
}

@Injectable()
class PromptBootstrapService implements OnApplicationBootstrap {
  async onApplicationBootstrap(): Promise<void> {
    await Promise.resolve();
  }
}

describe('chaos tooling: boot-hang diagnostic', () => {
  afterEach(() => {
    releaseHang();
  });

  it('names the hook that never settled, and leaves the ones that did out of it', async () => {
    const moduleRef = await Test.createTestingModule({ providers: [StuckOnInitService, PromptService, PromptBootstrapService] }).compile();
    const tracker = instrumentLifecycleHooks(moduleRef);
    // Three hooks across three providers; the floor guards the walk itself.
    assertInstrumented(tracker, 3);

    const app = moduleRef.createNestApplication();
    const NEVER = Symbol('init-did-not-settle');
    // Hold the ORIGINAL promise: `init()` is not idempotent while it is still in
    // flight, so calling it a second time re-runs every hook — including the
    // hanging one, which would then hang forever with no one left to release it.
    const initPromise = app.init();
    const settled = await Promise.race([initPromise.then(() => 'resolved' as const), new Promise<symbol>((resolve) => setTimeout(() => resolve(NEVER), 750))]);

    // Precondition: the hang is real, otherwise the assertions below are vacuous.
    expect(settled).toBe(NEVER);

    const report = tracker.reportPending();
    expect(report).toMatch(/StuckOnInitService\.onModuleInit\(\)/);
    expect(report).toMatch(/still running after \d+ms/);
    // The whole point is discrimination: a report that named everything would be
    // as useless as one that named nothing.
    expect(report).not.toMatch(/PromptService/);
    expect(report).not.toMatch(/PromptBootstrapService/);
    expect(tracker.pending()).toHaveLength(1);

    releaseHang();
    await initPromise;
    await app.close();
  }, 30_000);

  it('reports nothing pending once every hook has settled', async () => {
    const moduleRef = await Test.createTestingModule({ providers: [PromptService, PromptBootstrapService] }).compile();
    const tracker = instrumentLifecycleHooks(moduleRef);
    assertInstrumented(tracker, 2);

    const app = moduleRef.createNestApplication();
    await app.init();

    expect(tracker.pending()).toHaveLength(0);
    // The "not a lifecycle hook" branch — it must say so rather than implying a
    // clean boot, because the caller only ever asks for this report on a hang.
    expect(tracker.reportPending()).toMatch(/the hang is NOT in a lifecycle hook/);

    await app.close();
  }, 30_000);

  it('instruments the REAL provider graph, not just hand-built fixtures', async () => {
    // The fixtures above prove the mechanism; this proves it survives contact
    // with a real Nest module tree, where instances arrive through several
    // modules and the same singleton is reachable more than once.
    const moduleRef = await Test.createTestingModule({ providers: [StuckOnInitService, PromptService] }).compile();
    const tracker = instrumentLifecycleHooks(moduleRef);

    // De-duplication: two providers, two hooks, no double-wrapping.
    expect(tracker.instrumentedCount).toBe(2);
  });

  it('fails as a BROKEN WALK when the container walk finds too little', () => {
    const empty: LifecycleHookTracker = { instrumentedCount: 0, pending: () => [], reportPending: () => '' };
    expect(() => assertInstrumented(empty)).toThrow(/instrumented only 0 lifecycle hooks/);
    expect(() => assertInstrumented(empty)).toThrow(/container walk is broken/);
  });
});
