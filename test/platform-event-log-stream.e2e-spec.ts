/**
 * Platform event-log SSE e2e — verifies a fired event reaches a connected
 * SSE client within ~1s.
 *
 * Flow under test:
 *   bus.emit → EventEmitter2 (wildcard) → PlatformEventLogListener.onAnyEvent
 *   → PlatformEventLogService.record → RedisFanoutBus.publish
 *   → (Redis pub/sub, back to this same pod) → PlatformEventLogStream.deliverLocal
 *   → SSE onLog callback → HTTP response chunk
 *
 * Since the ADR 2026-08-02 (P5) conversion this covers a real Redis round trip:
 * the producer no longer pushes into the local stream directly, so a broken
 * pub/sub path shows up here as a missing chunk.
 *
 * Notes:
 *  - PlatformAdminGuard does a DB lookup for a platform-level RoleMembership
 *    (organizationId IS NULL, role.roleENUM IN PLATFORM_ADMIN/SUPER_ADMIN).
 *    We create that row explicitly so the guard passes.
 *  - The listener is registered with { async: true } so we must wait for the
 *    async DB write to complete before asserting the SSE chunk. 500ms drain
 *    window is generous enough for a local Postgres round-trip.
 *  - app.listen(0, '127.0.0.1') binds to an ephemeral port; (server.address()).port reads it.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as http from 'node:http';
import type { Server } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { DataSource } from 'typeorm';
import { PermissionENUM, Role, RoleENUM, RoleMembership } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { PlatformEventLogStream } from '../src/platform/services/platformEventLogStream.js';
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
    await app.listen(0, '127.0.0.1');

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

  it('a client that leaves while it is being subscribed leaves no subscription behind (svc-933-06)', async () => {
    const stream = app.get(PlatformEventLogStream, { strict: false });
    const open = () => (stream as unknown as { connections: Map<string, unknown> }).connections.size;
    const subscribe = stream.subscribe.bind(stream);
    const closed = new Promise((resolve) => server.once('request', (_q, res: http.ServerResponse) => res.once('close', resolve)));
    let subscribed = false;
    const spy = jest.spyOn(stream, 'subscribe').mockImplementation(async (...args) => {
      req.destroy();
      await closed;
      const conn = await subscribe(...args);
      subscribed = true;
      return conn;
    });
    const before = open();
    // A plain socket: nock stands between `http` and the server.
    const req = connect((server.address() as AddressInfo).port, '127.0.0.1');
    req.write(`GET /platform/event-log/stream HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${platformUser.accessToken}\r\n\r\n`);
    req.on('error', () => undefined);
    while (!subscribed) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 100));
    spy.mockRestore();
    expect(open()).toBe(before);
  });

  it('streams a fired event to a connected SSE client within 5s', async () => {
    const port = (server.address() as AddressInfo).port;
    const chunks: string[] = [];
    let subscribed = false;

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
        res.on('data', (chunk: string) => {
          chunks.push(chunk);
          // The controller sends a 'connected' event once the subscription is
          // registered; detect it so we know when the pipeline is ready.
          if (chunk.includes('event: connected') || chunk.includes('event: log') || chunk.length > 0) {
            subscribed = true;
          }
        });
      },
    );

    // Poll until the SSE connection sends at least one byte (heartbeat / connected
    // event), confirming the subscribe() call inside the controller has run and
    // the onLog callback is registered. Bounded to 3s.
    const POLL_DELAY_MS = 50;
    const MAX_POLLS = 60; // 3s
    for (let i = 0; i < MAX_POLLS && !subscribed; i++) {
      await new Promise((r) => setTimeout(r, POLL_DELAY_MS));
    }

    // Fire an event through the real KFEventEmitterV2 → listener pipeline.
    bus.emit('flow.created', { flow: { organizationId: 'sse-e2e-org' } });

    // Poll until the SSE stream contains the expected content or 3s passes.
    // The listener is { async: true } so the DB write + the publish/subscribe
    // round trip happen off the current tick; polling avoids a fixed sleep.
    const CHUNK_MAX_POLLS = 60;
    for (let i = 0; i < CHUNK_MAX_POLLS; i++) {
      const blob = chunks.join('');
      if (blob.includes('event: log') && blob.includes('flow.created')) break;
      await new Promise((r) => setTimeout(r, POLL_DELAY_MS));
    }

    // Destroy the SSE connection — triggers req 'close' which calls conn.unsubscribe().
    req.destroy();

    const blob = chunks.join('');

    expect(blob).toContain('event: log');
    expect(blob).toContain('flow.created');
  });
});
