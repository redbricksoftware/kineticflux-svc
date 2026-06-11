/**
 * Platform event-log SSE e2e — verifies a fired event reaches a connected
 * SSE client within ~1s.
 *
 * Flow under test:
 *   bus.emit → EventEmitter2 (wildcard) → PlatformEventLogListener.onAnyEvent
 *   → PlatformEventLogService.record → PlatformEventLogStream.push
 *   → SSE onLog callback → HTTP response chunk
 *
 * Notes:
 *  - PlatformAdminGuard does a DB lookup for a platform-level RoleMembership
 *    (organizationId IS NULL, role.roleENUM IN PLATFORM_ADMIN/SUPER_ADMIN).
 *    We create that row explicitly so the guard passes.
 *  - The listener is registered with { async: true } so we must wait for the
 *    async DB write to complete before asserting the SSE chunk. 500ms drain
 *    window is generous enough for a local Postgres round-trip.
 *  - app.listen(0) binds to an ephemeral port; (server.address()).port reads it.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as http from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DataSource } from 'typeorm';
import { PermissionENUM, Role, RoleENUM, RoleMembership } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { KFEventEmitterV2 } from '../src/shared/events/kfEventEmitterV2.service.js';
import { bootstrapPlatformUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer } from './helpers/http.js';

describe('Platform event-log SSE (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let bus: KFEventEmitterV2;
  let server: Server;

  /** Platform-admin user whose JWT will be attached to the SSE request. */
  let platformUser: BootstrappedUser;
  /** The DB-level RoleMembership row required by PlatformAdminGuard. */
  let platformMembership: RoleMembership;

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();

    app = mod.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));

    // Bind to an ephemeral port so we can read it after listen().
    await app.listen(0);

    ds = mod.get(DataSource);
    jwt = mod.get(JwtService);
    bus = mod.get(KFEventEmitterV2);
    server = httpServer(app);

    // Mint a platform-admin user (JWT only) with PLATFORM_ADMIN permission.
    platformUser = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN]);

    // PlatformAdminGuard queries the DB for a platform-level RoleMembership
    // (organizationId IS NULL). Create that row so the guard passes.
    const platformRole = await ds.getRepository(Role).findOneOrFail({
      where: { roleENUM: RoleENUM.PLATFORM_ADMIN },
    });
    platformMembership = await ds.getRepository(RoleMembership).save(
      ds.getRepository(RoleMembership).create({
        userId: platformUser.user.userId,
        // Platform-scoped membership — no org. The entity field is
        // `organizationId?: string`; TypeORM persists undefined as NULL.
        organizationId: undefined,
        roleId: platformRole.roleId,
        isActive: true,
      }),
    );
  });

  afterAll(async () => {
    // Clean up in reverse FK order.
    await ds.getRepository(RoleMembership).delete({ roleMembershipId: platformMembership.roleMembershipId });
    await deleteBootstrappedUser(ds, platformUser);
    // Force-close any lingering SSE sockets BEFORE app.close(). The test's
    // client-side req.destroy() races the server-side socket teardown; when the
    // server socket is still half-open, app.close() blocks until the 90s hook
    // timeout (intermittent afterAll hang). closeAllConnections() makes teardown
    // deterministic. Guarded for older http.Server without the method.
    server.closeAllConnections?.();
    await app.close();
  });

  it('streams a fired event to a connected SSE client within 1s', async () => {
    const port = (server.address() as AddressInfo).port;
    const chunks: string[] = [];

    // Open the SSE connection.
    const req = http.get(
      {
        port,
        path: '/platform/event-log/stream',
        headers: {
          Authorization: `Bearer ${platformUser.accessToken}`,
          Accept: 'text/event-stream',
        },
      },
      (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => chunks.push(chunk));
      },
    );

    // Wait for the SSE connection to be fully established and the subscribe()
    // call inside the controller to register the onLog callback (ready = true).
    await new Promise((resolve) => setTimeout(resolve, 200));

    // Fire an event through the real KFEventEmitterV2 → listener pipeline.
    bus.emit('flow.created', { flow: { organizationId: 'sse-e2e-org' } });

    // Give the async listener + DB write + stream.push time to complete.
    // The listener is { async: true } so the write happens off the current tick.
    await new Promise((resolve) => setTimeout(resolve, 500));

    // Destroy the SSE connection — triggers req 'close' which calls conn.unsubscribe().
    req.destroy();

    const blob = chunks.join('');

    expect(blob).toContain('event: log');
    expect(blob).toContain('flow.created');
  });
});
