// svc/src/platform/queue-health/queueMetrics.controller.spec.ts
//
// Guard-wiring pin for the M1 split (SSE-scaling ADR §5): the JSON route must
// keep requiring a user JWT + PLATFORM_ADMIN, and the Prometheus route must
// be reachable WITHOUT one (MetricsScrapeGuard only). A regression here would
// either lock Prometheus out again or accidentally drop PLATFORM_ADMIN from
// the JSON route — both are worth a metadata-level pin, same pattern as
// RunArtifactsInternalController's guard-wiring spec.
import 'reflect-metadata';
import { QueueMetricsController } from './queueMetrics.controller.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { MetricsScrapeGuard } from '../guards/metricsScrape.guard.js';
import { IS_PUBLIC_KEY } from '../../auth/decorators/public.decorator.js';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import { PermissionENUM } from '@kineticflux/shared-dto/enums/index';

const GUARDS_METADATA = '__guards__';

/**
 * Reflect.getMetadata needs the raw handler *function* (method decorators
 * write metadata onto `descriptor.value`, not the class). Reading it via
 * `proto.getMetrics` types the expression as a bound class method, which
 * trips `@typescript-eslint/unbound-method` even though we only ever read
 * metadata off it and never call it. Going through the property descriptor
 * erases that type, so the reflection reads stay lint-clean without a
 * blanket rule suppression.
 */
function handlerOf(proto: object, methodName: string): object {
  const descriptor = Object.getOwnPropertyDescriptor(proto, methodName);
  if (!descriptor?.value) throw new Error(`handlerOf: no method "${methodName}" on prototype`);
  return descriptor.value as object;
}

describe('QueueMetricsController — guard wiring (M1)', () => {
  const proto: object = QueueMetricsController.prototype;
  const getMetricsHandler = handlerOf(proto, 'getMetrics');
  const getPrometheusMetricsHandler = handlerOf(proto, 'getPrometheusMetrics');

  describe('GET /admin/queue-metrics (JSON route)', () => {
    it('keeps the full user-auth guard stack', () => {
      const guards = (Reflect.getMetadata(GUARDS_METADATA, getMetricsHandler) ?? []) as unknown[];
      expect(guards).toContain(AccessTokenGuard);
      expect(guards).toContain(PermissionsRESTGuard);
      expect(guards).toContain(PlatformAdminGuard);
    });

    it('does NOT carry MetricsScrapeGuard', () => {
      const guards = (Reflect.getMetadata(GUARDS_METADATA, getMetricsHandler) ?? []) as unknown[];
      expect(guards).not.toContain(MetricsScrapeGuard);
    });

    it('still requires PLATFORM_ADMIN', () => {
      const perms = Reflect.getMetadata(PERMISSIONS_KEY, getMetricsHandler) as PermissionENUM[] | undefined;
      expect(perms).toContain(PermissionENUM.PLATFORM_ADMIN);
    });

    it('is not exempted from the global auth pipeline', () => {
      const isPublic = Reflect.getMetadata(IS_PUBLIC_KEY, getMetricsHandler) as boolean | undefined;
      expect(isPublic).not.toBe(true);
    });
  });

  describe('GET /admin/queue-metrics/prometheus (scrape route)', () => {
    it('is exempt from the global AccessTokenGuard/PermissionsRESTGuard pipeline', () => {
      const isPublic = Reflect.getMetadata(IS_PUBLIC_KEY, getPrometheusMetricsHandler) as boolean | undefined;
      expect(isPublic).toBe(true);
    });

    it('carries ONLY MetricsScrapeGuard — no PlatformAdminGuard, no user-JWT guards', () => {
      const guards = (Reflect.getMetadata(GUARDS_METADATA, getPrometheusMetricsHandler) ?? []) as unknown[];
      expect(guards).toEqual([MetricsScrapeGuard]);
    });

    it('carries no @RequirePermissions (auth is the scrape token, not RBAC)', () => {
      const perms = Reflect.getMetadata(PERMISSIONS_KEY, getPrometheusMetricsHandler) as PermissionENUM[] | undefined;
      expect(perms).toBeUndefined();
    });
  });
});
