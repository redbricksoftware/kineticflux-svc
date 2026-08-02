import { expect } from '@jest/globals';
import type { PermissionENUM } from '@kineticflux/shared-dto';
import { PERMISSIONS_KEY } from '../src/auth/decorators/permissions.decorator.js';
import { IS_PUBLIC_KEY } from '../src/auth/decorators/public.decorator.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyClass = new (...args: any[]) => unknown;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyHandler = (...args: any[]) => unknown;

export interface ControllerGuardExpectation {
  /** The controller CLASS (not an instance) — e.g. `PlatformRunsController`. */
  controllerClass: AnyClass;
  /**
   * Guard classes that must be present in the class-level `__guards__`
   * Reflect metadata (i.e. `@UseGuards(...)` applied at the controller). Order
   * is not checked — each is verified independently via `toContain`.
   */
  expectedGuards: AnyClass[];
  /**
   * Expected class-level `@RequirePermissions(...)` payload, when the
   * controller gates ALL its routes with one permission set at the class
   * level (the common case). Omit for controllers with no class-level
   * `@RequirePermissions` (e.g. every route sets its own).
   */
  classPermissions?: PermissionENUM[];
  /**
   * Expected per-HANDLER `@RequirePermissions(...)` payload, keyed by the
   * controller's method name. A handler-level `@RequirePermissions` always
   * wins over a class-level one (NestJS `Reflector.get` semantics), so this
   * is the right place to pin a route whose permission differs from its
   * siblings (e.g. platformImpersonation's PLATFORM_IMPERSONATE-vs-
   * PLATFORM_ADMIN split).
   */
  handlerPermissions?: Record<string, PermissionENUM[]>;
  /**
   * Expected `@Public()` state on the controller class. `true` asserts
   * `IS_PUBLIC_KEY` is set; `false` asserts it is NOT set (falsy). Omit to
   * skip the check entirely (most controllers never touch this decorator).
   */
  expectPublic?: boolean;
}

/**
 * Reflect-based assertion of a controller's authz wiring — the guard stack
 * (`__guards__`, i.e. `@UseGuards(...)`), `@RequirePermissions(...)`
 * (class- and/or handler-level), and `@Public()`.
 *
 * Centralizes the copy-pasted `Reflect.getMetadata('__guards__', X)` /
 * `reflector.get(PERMISSIONS_KEY, X)` pattern that was previously
 * hand-rolled per-spec (and, per SVC-TEST-103/117/122, frequently just
 * missing). One call pins the WHOLE authz surface of a controller so a
 * guard-drop or permission-downgrade regression fails the spec instead of
 * shipping green.
 *
 * Deliberately Reflect-based (reads decorator metadata directly) rather than
 * spinning up a Nest TestingModule + real guards — this is a STATIC wiring
 * check (did the decorator get applied at all), not a behavioral one; guard
 * BEHAVIOR (e.g. does PermissionsRESTGuard actually deny) is each guard's own
 * spec's job.
 */
export function assertControllerGuardMetadata(expectation: ControllerGuardExpectation): void {
  const { controllerClass, expectedGuards, classPermissions, handlerPermissions, expectPublic } = expectation;

  const guards = (Reflect.getMetadata('__guards__', controllerClass) as unknown[] | undefined) ?? [];
  for (const guard of expectedGuards) {
    expect(guards).toContain(guard);
  }

  if (classPermissions !== undefined) {
    const perms = Reflect.getMetadata(PERMISSIONS_KEY, controllerClass) as PermissionENUM[] | undefined;
    expect(perms).toEqual(classPermissions);
  }

  if (handlerPermissions !== undefined) {
    const proto = controllerClass.prototype as Record<string, AnyHandler>;
    for (const [methodName, expectedPerms] of Object.entries(handlerPermissions)) {
      const handler = proto[methodName];
      expect(handler).toBeDefined();
      const perms = Reflect.getMetadata(PERMISSIONS_KEY, handler) as PermissionENUM[] | undefined;
      expect(perms).toEqual(expectedPerms);
    }
  }

  if (expectPublic !== undefined) {
    const isPublic = Reflect.getMetadata(IS_PUBLIC_KEY, controllerClass) as boolean | undefined;
    expect(Boolean(isPublic)).toBe(expectPublic);
  }
}
