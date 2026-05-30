import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import type { InstanceWrapper } from '@nestjs/core/injector/instance-wrapper.js';
import { NO_PERMISSION_CHECK_KEY, PERMISSIONS_ALL_KEY, PERMISSIONS_KEY } from '../decorators/permissions.decorator.js';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator.js';

// Stable NestJS metadata keys set by the @Get/@Post/... route decorators.
// We avoid importing them from '@nestjs/common/constants' — that subpath has no
// nodenext-resolvable type export and breaks the native-ESM build. These string
// literals are part of NestJS's public decorator contract and do not change.
const PATH_METADATA = 'path';
const METHOD_METADATA = 'method';

/**
 * Boot-time guarantee that the global deny-by-default RBAC pipeline has no
 * silent holes (svc-auth-rbac.md HIGH).
 *
 * With PermissionsRESTGuard registered as a global APP_GUARD, every route is
 * permission-gated by default. A route that declares no @RequirePermissions
 * and no explicit opt-out (@NoPermissionCheck() — authenticated-but-no-RBAC, or
 * @Public() — exempt from the global pipeline) would 403 for everyone. Rather
 * than discover that at runtime, this service walks every controller handler at
 * application bootstrap and FAILS FAST if any handler carries none of:
 *   - @RequirePermissions / @RequireAllPermissions  (gated)
 *   - @NoPermissionCheck()                          (auth-only, explicit)
 *   - @Public()                                     (exempt, explicit)
 *
 * This is the CI/startup check the audit asks for: a new endpoint that forgets
 * its guard cannot ship silently — boot (and every e2e that builds AppModule)
 * breaks loudly with the exact offending Controller.handler list.
 */
@Injectable()
export class AuthRouteAuditService implements OnApplicationBootstrap {
  private readonly logger = new Logger(AuthRouteAuditService.name);

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly metadataScanner: MetadataScanner,
    private readonly reflector: Reflector,
  ) {}

  onApplicationBootstrap(): void {
    const violations = this.findUnguardedRoutes();
    if (violations.length > 0) {
      const list = violations.map((v) => `  - ${v}`).join('\n');
      throw new Error(
        `FATAL: ${violations.length} route handler(s) have neither @RequirePermissions/@RequireAllPermissions ` +
          `nor an explicit opt-out (@NoPermissionCheck() or @Public()). With the global PermissionsRESTGuard ` +
          `these would 403 for everyone. Add the correct decorator:\n${list}`,
      );
    }
    this.logger.log('Route RBAC audit passed: every handler is permission-gated or explicitly opted out.');
  }

  /** Returns "Controller.handler" for every HTTP handler missing all markers. */
  findUnguardedRoutes(): string[] {
    const violations: string[] = [];
    const controllers: InstanceWrapper[] = this.discovery.getControllers();

    for (const wrapper of controllers) {
      const instance = wrapper.instance as Record<string, unknown> | null | undefined;
      if (!instance) continue;
      const prototype = Object.getPrototypeOf(instance) as Record<string, unknown> | null;
      if (!prototype) continue;

      const methodNames = this.metadataScanner.getAllMethodNames(prototype);
      for (const methodName of methodNames) {
        const handler = prototype[methodName];
        if (typeof handler !== 'function') continue;

        // Only consider methods that are actual HTTP route handlers — they
        // carry @Get/@Post/... which set both PATH_METADATA and METHOD_METADATA.
        const httpMethod: unknown = Reflect.getMetadata(METHOD_METADATA, handler);
        const hasPath = Reflect.hasMetadata(PATH_METADATA, handler);
        if (!hasPath || httpMethod === undefined) continue;

        const targets = [handler, instance.constructor];
        const requireAny = this.reflector.getAllAndOverride<unknown[] | undefined>(PERMISSIONS_KEY, targets);
        const requireAll = this.reflector.getAllAndOverride<unknown[] | undefined>(PERMISSIONS_ALL_KEY, targets);
        const noCheck = this.reflector.getAllAndOverride<boolean | undefined>(NO_PERMISSION_CHECK_KEY, targets);
        const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC_KEY, targets);

        const gated = (requireAny && requireAny.length > 0) || (requireAll && requireAll.length > 0);
        if (gated || noCheck || isPublic) continue;

        violations.push(`${instance.constructor.name}.${methodName}`);
      }
    }
    return violations.sort();
  }
}
