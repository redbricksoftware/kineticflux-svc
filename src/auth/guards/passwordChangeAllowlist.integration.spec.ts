import { jest as jestEsm } from '@jest/globals';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Type } from '@nestjs/common';
import { MetadataScanner, Reflector } from '@nestjs/core';
import { ALLOWED_DURING_PASSWORD_CHANGE_KEY } from '../decorators/allowedDuringPasswordChange.decorator.js';

// Native ESM has no __dirname; derive it from import.meta.url.
const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = resolve(__dirname, '../..');

// Stable NestJS metadata keys set by @Controller / @Get/@Post/... — same string
// literals (and same rationale) as authRouteAudit.service.ts: the
// '@nestjs/common/constants' subpath has no nodenext-resolvable type export.
const PATH_METADATA = 'path';
const METHOD_METADATA = 'method';

/**
 * PL-1 allowlist audit (whole-app sweep, no infra).
 *
 * The global PasswordChangeRequiredGuard rejects every authenticated route for
 * a mustChangePassword-flagged user EXCEPT routes carrying
 * @AllowedDuringPasswordChange(). That allowlist is a security invariant in
 * both directions:
 *   - WIDENING it silently would let temp-password holders reach more of the
 *     API before rotating (security hole);
 *   - NARROWING it would break the forced-change UX (the web shell needs
 *     /auth/profile + /auth/useraccess to render the screen, and
 *     /auth/change-password to escape it).
 *
 * So this spec asserts the discovered set EQUALS the exact three-route list —
 * any drift in either direction fails CI with the offending handler named.
 *
 * Mechanics: the real AppModule cannot be compiled in the unit tier
 * (TypeOrmModule connects during module instantiation — that check lives in
 * test/global-rbac-guard.e2e-spec.ts territory), so instead of DiscoveryService
 * we import every real `*.controller.ts` under src/ and scan its exported
 * @Controller classes with the same MetadataScanner + Reflector +
 * handler-then-class getAllAndOverride the guard itself uses. The
 * "every-@Controller-class-lives-in-a-*.controller.ts-file" naming convention
 * this glob relies on is verified as part of this spec (see the second test).
 */

// snowflake-sdk (reached transitively via @kineticflux/runner's snowflake
// connector when the controller graph is imported) fires an async telemetry
// platform-detection probe at import time that outlives the jest environment
// and logs a post-teardown ReferenceError. This sweep only reads decorator
// metadata — no Snowflake runtime is exercised — so stub the SDK out entirely.
// Its connector modules never touch the SDK at module scope, so an empty
// default export is sufficient.
jestEsm.unstable_mockModule('snowflake-sdk', () => ({ default: {} }));

interface ControllerClass {
  name: string;
  prototype: Record<string, unknown>;
}

function listSourceFiles(): string[] {
  return readdirSync(SRC_ROOT, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts') && !f.endsWith('.d.ts'))
    .map((f) => join(SRC_ROOT, f));
}

describe('@AllowedDuringPasswordChange allowlist (whole-app metadata sweep)', () => {
  const scanner = new MetadataScanner();
  const reflector = new Reflector();

  async function discover(): Promise<{ controllers: ControllerClass[]; routeHandlerCount: number; allowlisted: string[] }> {
    const controllerFiles = listSourceFiles().filter((f) => f.endsWith('.controller.ts'));
    const controllers = new Set<ControllerClass>();

    for (const file of controllerFiles) {
      const mod = (await import(file)) as Record<string, unknown>;
      for (const exported of Object.values(mod)) {
        // @Controller() stamps PATH_METADATA on the class itself — this is what
        // distinguishes real HTTP controllers from event controllers / abstract
        // bases that happen to live in *.controller.ts files.
        if (typeof exported === 'function' && Reflect.hasMetadata(PATH_METADATA, exported)) {
          controllers.add(exported);
        }
      }
    }

    let routeHandlerCount = 0;
    const allowlisted: string[] = [];
    for (const cls of controllers) {
      for (const methodName of scanner.getAllMethodNames(cls.prototype)) {
        const handler = cls.prototype[methodName];
        if (typeof handler !== 'function') continue;
        // Only actual HTTP route handlers — @Get/@Post/... set both keys
        // (same filter as AuthRouteAuditService.findUnguardedRoutes).
        const httpMethod: unknown = Reflect.getMetadata(METHOD_METADATA, handler);
        if (!Reflect.hasMetadata(PATH_METADATA, handler) || httpMethod === undefined) continue;
        routeHandlerCount += 1;

        // Handler-then-class precedence — identical to the guard's own lookup,
        // so a class-level @AllowedDuringPasswordChange() is caught too.
        const allowed = reflector.getAllAndOverride<boolean | undefined>(ALLOWED_DURING_PASSWORD_CHANGE_KEY, [handler, cls as unknown as Type]);
        if (allowed) allowlisted.push(`${cls.name}.${methodName}`);
      }
    }
    return { controllers: [...controllers], routeHandlerCount, allowlisted: allowlisted.sort() };
  }

  it('is EXACTLY changePassword + profile + useraccess — nothing more (widening = security hole), nothing less (narrowing breaks the forced-change UX)', async () => {
    const { controllers, routeHandlerCount, allowlisted } = await discover();

    // Sanity floors: if the glob or metadata filters ever break, the sweep must
    // not silently pass by discovering (nearly) nothing. ~125 controllers /
    // ~400 route handlers exist today; floors are set well below with room to
    // shrink, but high enough that an empty/broken scan trips them.
    expect(controllers.length).toBeGreaterThan(100);
    expect(routeHandlerCount).toBeGreaterThan(300);
    expect(controllers.some((c) => c.name === 'AuthController')).toBe(true);

    expect(allowlisted).toEqual(['AuthController.changePassword', 'AuthController.profile', 'AuthController.useraccess']);
  }, 120_000);

  it('naming convention the sweep relies on holds: every @Controller class lives in a *.controller.ts file', () => {
    // The glob above only imports *.controller.ts. If someone defines an HTTP
    // controller in a differently-named file, the sweep would silently miss it
    // — so verify the convention against the raw source text (decorator usage
    // at line start, i.e. real usage rather than a comment/string mention).
    const offenders = listSourceFiles()
      .filter((f) => !f.endsWith('.controller.ts'))
      .filter((f) => /^@Controller\(/m.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
