import { Controller, Get, Module } from '@nestjs/common';
import { DiscoveryModule, DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AuthRouteAuditService } from './authRouteAudit.service.js';
import { NoPermissionCheck, RequirePermissions } from '../decorators/permissions.decorator.js';
import { Public } from '../decorators/public.decorator.js';

// A controller whose every handler is explicitly accounted for: permission-gated,
// auth-only, or public. The audit must never flag any of these.
@Controller('guarded')
class GuardedController {
  @Get('gated')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  gated(): string {
    return 'ok';
  }

  @Get('auth-only')
  @NoPermissionCheck()
  authOnly(): string {
    return 'ok';
  }

  @Get('public')
  @Public()
  pub(): string {
    return 'ok';
  }
}

// A controller with a handler that carries NONE of the markers — the exact
// mistake the boot-time audit must catch (it would 403 for everyone under the
// global PermissionsRESTGuard).
@Controller('leaky')
class LeakyController {
  @Get('forgot-guard')
  forgotGuard(): string {
    return 'oops';
  }
}

/**
 * Drives AuthRouteAuditService against a synthetic controller set. The
 * positive case ("zero unguarded handlers in the real AppModule") is covered by
 * test/global-rbac-guard.e2e-spec.ts which boots the full app; this spec adds
 * the regression-critical NEGATIVE case (svc-auth-rbac-2): a deliberately
 * guard-less handler is detected AND onApplicationBootstrap() throws — proving
 * the boot guarantee actually fails the process rather than no-op'ing.
 */
describe('AuthRouteAuditService (integration)', () => {
  async function buildAudit(controllers: unknown[]): Promise<AuthRouteAuditService> {
    @Module({ controllers: controllers as never[] })
    class TestRoutesModule {}

    const moduleRef = await Test.createTestingModule({
      // DiscoveryModule (imported at the same level as the providers) exposes
      // DiscoveryService + Reflector; MetadataScanner is provided explicitly.
      imports: [DiscoveryModule, TestRoutesModule],
      providers: [AuthRouteAuditService, MetadataScanner],
    }).compile();
    void moduleRef.get(DiscoveryService);
    void moduleRef.get(Reflector);
    return moduleRef.get(AuthRouteAuditService);
  }

  it('returns [] when every handler carries a marker', async () => {
    const audit = await buildAudit([GuardedController]);
    expect(audit.findUnguardedRoutes()).toEqual([]);
  });

  it('flags a handler that declares none of @RequirePermissions / @NoPermissionCheck / @Public', async () => {
    const audit = await buildAudit([GuardedController, LeakyController]);
    expect(audit.findUnguardedRoutes()).toEqual(['LeakyController.forgotGuard']);
  });

  it('onApplicationBootstrap() THROWS when an unguarded handler is present', async () => {
    const audit = await buildAudit([LeakyController]);
    expect(() => audit.onApplicationBootstrap()).toThrow(/LeakyController\.forgotGuard/);
  });

  it('onApplicationBootstrap() does NOT throw when all handlers are accounted for', async () => {
    const audit = await buildAudit([GuardedController]);
    expect(() => audit.onApplicationBootstrap()).not.toThrow();
  });
});
