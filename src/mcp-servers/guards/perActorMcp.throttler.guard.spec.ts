// svc/src/mcp-servers/guards/perActorMcp.throttler.guard.spec.ts
import type { Server } from 'node:http';
import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { McpOAuthGuard } from '../../oauth/guards/mcpOAuth.guard.js';
import { McpServerLookupService } from '../../oauth/services/mcpServerLookup.service.js';
import { RateLimitGuard } from '../../shared/guards/rateLimit.guard.js';
import { McpServerRuntimeController } from '../controllers/mcpServerRuntime.controller.js';
import { McpServerDispatchService } from '../services/mcpServerDispatch.service.js';
import { McpServerToolsetService } from '../services/mcpServerToolset.service.js';
import { Reflector } from '@nestjs/core';
import { ThrottlerModule, type ThrottlerModuleOptions, type ThrottlerStorage } from '@nestjs/throttler';
import type { McpActor } from '../../oauth/oauth.types.js';
import { PerActorMcpThrottlerGuard } from './perActorMcp.throttler.guard.js';

/** The protected `getTracker` surface this unit test drives directly. */
interface GuardInternals {
  getTracker(req: Record<string, unknown>): Promise<string>;
}

/** Reaches the protected `getTracker` via one typed boundary cast. */
function trackerOf(guard: PerActorMcpThrottlerGuard, req: Record<string, unknown>): Promise<string> {
  return (guard as unknown as GuardInternals).getTracker(req);
}

function makeUserActor(overrides: Partial<McpActor> = {}): McpActor {
  return { kind: 'user', userId: 'user-A', clientId: 'client-A', organizationId: 'org-A', mcpServerId: 'server-A', scopes: [], ...overrides };
}
function makeClientActor(overrides: Partial<McpActor> = {}): McpActor {
  return { kind: 'client', clientId: 'client-A', organizationId: 'org-A', mcpServerId: 'server-A', scopes: [], ...overrides };
}

describe('PerActorMcpThrottlerGuard', () => {
  let guard: PerActorMcpThrottlerGuard;

  beforeEach(() => {
    // ThrottlerGuard takes (options, storageService, reflector). For a unit test
    // we instantiate with minimal stubs and only exercise getTracker via the
    // protected method. Same pattern as PerUserMcpThrottlerGuard's spec.
    const options = {} as unknown as ThrottlerModuleOptions;
    const storage = {} as unknown as ThrottlerStorage;
    guard = new PerActorMcpThrottlerGuard(options, storage, new Reflector());
  });

  it('keys the tracker on a user actor → mcp-server:user:<userId>', async () => {
    const req = { mcpActor: makeUserActor({ userId: 'user-A' }), ip: '1.2.3.4' };
    const tracker = await trackerOf(guard, req);
    expect(tracker).toBe('mcp-server:user:user-A');
  });

  it('yields independent keys for different users', async () => {
    const t1 = await trackerOf(guard, { mcpActor: makeUserActor({ userId: 'user-A' }), ip: '1.2.3.4' });
    const t2 = await trackerOf(guard, { mcpActor: makeUserActor({ userId: 'user-B' }), ip: '1.2.3.4' });
    expect(t1).not.toBe(t2);
    expect(t1).toBe('mcp-server:user:user-A');
    expect(t2).toBe('mcp-server:user:user-B');
  });

  it('keys the tracker on a client actor → mcp-server:client:<clientId>', async () => {
    const req = { mcpActor: makeClientActor({ clientId: 'client-B' }), ip: '1.2.3.4' };
    const tracker = await trackerOf(guard, req);
    expect(tracker).toBe('mcp-server:client:client-B');
  });

  it('yields independent keys for different clients', async () => {
    const t1 = await trackerOf(guard, { mcpActor: makeClientActor({ clientId: 'client-A' }), ip: '1.2.3.4' });
    const t2 = await trackerOf(guard, { mcpActor: makeClientActor({ clientId: 'client-B' }), ip: '1.2.3.4' });
    expect(t1).not.toBe(t2);
    expect(t1).toBe('mcp-server:client:client-A');
    expect(t2).toBe('mcp-server:client:client-B');
  });

  it('falls back to mcp-server:ip:<ip> when req.mcpActor is absent', async () => {
    const req = { ip: '9.9.9.9' };
    const tracker = await trackerOf(guard, req);
    expect(tracker).toBe('mcp-server:ip:9.9.9.9');
  });

  it('returns mcp-server:ip:unknown when neither mcpActor nor ip is present', async () => {
    const req = {};
    const tracker = await trackerOf(guard, req);
    expect(tracker).toBe('mcp-server:ip:unknown');
  });
});

describe('the limit of the virtual MCP servers (svc-987-01)', () => {
  let app: INestApplication;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 300 }])],
      controllers: [McpServerRuntimeController],
      providers: [{ provide: APP_GUARD, useClass: RateLimitGuard }, ...[McpServerLookupService, McpServerToolsetService, McpServerDispatchService].map((provide) => ({ provide, useValue: { findByIdInOrg: () => Promise.resolve({ slug: 's' }) } }))],
    })
      .overrideGuard(McpOAuthGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          const req = ctx.switchToHttp().getRequest<{ headers: Record<string, string>; mcpActor?: unknown }>();
          req.mcpActor = { kind: 'user', userId: req.headers['x-user'] };
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    await app.init();
  });
  afterEach(() => app.close());

  const url = '/organizations/o/mcp/s';
  const get = async (user: string) =>
    (
      await request(app.getHttpServer() as Server)
        .get(url)
        .set('x-user', user)
    ).status;

  it('is 60 a minute for each person, also for several behind one address', async () => {
    for (const user of ['ann', 'ben']) {
      const answers: number[] = [];
      for (let i = 0; i < 61; i++) answers.push(await get(user));
      expect(answers).toEqual([...Array<number>(60).fill(405), 429]);
    }
  });

  it.each(['tools/call', 'tools/list'])('counts each %s of a batch (svc-1002-01)', async (method) => {
    const call = { jsonrpc: '2.0', method, params: { name: 'x', arguments: {} } };
    const batch = Array.from({ length: 61 }, (_, id) => ({ ...call, id }));
    expect(
      (
        await request(app.getHttpServer() as Server)
          .post(url)
          .set('x-user', 'ann')
          .send(batch)
      ).status,
    ).toBe(429);
  });
});
