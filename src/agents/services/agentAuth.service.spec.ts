// svc/src/agents/services/agentAuth.service.spec.ts
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { Agent, AgentStatusENUM } from '@kineticflux/shared-dto';
import { AgentAuthService, AgentContext, deriveLookupKey } from './agentAuth.service.js';
import * as argon2 from 'argon2';

describe('AgentAuthService', () => {
  let svc: AgentAuthService;
  let mockManager: { findOne: jest.Mock<Promise<Agent | null>, [unknown, unknown]>; find: jest.Mock };

  const makeAgent = (overrides: Partial<Agent> = {}): Agent =>
    ({
      agentId: 'a-1',
      organizationId: 'org-1',
      name: 'Test Agent',
      status: AgentStatusENUM.ACTIVE,
      sessionTokenHash: null,
      tokenLookupKey: null,
      runsMaxConcurrent: 5,
      egressIpAllowlist: null,
      ...overrides,
    }) as Agent;

  beforeEach(async () => {
    // Provide a test HMAC key so deriveLookupKey does not throw.
    // The 'deriveLookupKey throws when neither … is set' test clears both and
    // restores them in its own finally block.
    process.env.AGENT_TOKEN_LOOKUP_SECRET = 'test-hmac-key-for-unit-tests';
    mockManager = { findOne: jest.fn<Promise<Agent | null>, [unknown, unknown]>(), find: jest.fn() };
    const module = await Test.createTestingModule({
      providers: [AgentAuthService, { provide: DataSource, useValue: { manager: mockManager } }],
    }).compile();
    svc = module.get(AgentAuthService);
  });

  afterEach(() => {
    delete process.env.AGENT_TOKEN_LOOKUP_SECRET;
  });

  it('rejects an empty bearer', async () => {
    await expect(svc.verifyBearer('', '1.2.3.4')).rejects.toThrow(/invalid/i);
  });

  it('rejects when no agent matches', async () => {
    mockManager.findOne.mockResolvedValue(null);
    await expect(svc.verifyBearer('a'.repeat(64), '1.2.3.4')).rejects.toThrow();
  });

  it('looks the candidate up by indexed tokenLookupKey, not an O(N) scan', async () => {
    const token = 'g'.repeat(64);
    const hash = await argon2.hash(token, { type: argon2.argon2id });
    mockManager.findOne.mockResolvedValue(makeAgent({ sessionTokenHash: hash }));

    await svc.verifyBearer(token, '1.2.3.4');

    // never falls back to find()-all
    expect(mockManager.find).not.toHaveBeenCalled();
    expect(mockManager.findOne).toHaveBeenCalledTimes(1);
    const callArg = mockManager.findOne.mock.calls[0][1] as {
      where: { status: AgentStatusENUM; tokenLookupKey: string };
    };
    expect(callArg.where.status).toBe(AgentStatusENUM.ACTIVE);
    expect(callArg.where.tokenLookupKey).toBe(deriveLookupKey(token));
  });

  it('does NOT scan all agents for a bogus token (DoS guard)', async () => {
    // No candidate row matches the indexed tokenLookupKey → the method rejects
    // without ever loading the full active-agent set. Because the candidate set
    // is a single findOne result (never a find()-all), argon2.verify runs at
    // most once per request — an attacker cannot drive O(N) argon2 cost.
    mockManager.findOne.mockResolvedValue(null);

    await expect(svc.verifyBearer('z'.repeat(64), '1.2.3.4')).rejects.toThrow();

    expect(mockManager.find).not.toHaveBeenCalled();
    expect(mockManager.findOne).toHaveBeenCalledTimes(1);
  });

  it('rejects revoked agents', async () => {
    const token = 'b'.repeat(64);
    const hash = await argon2.hash(token, { type: argon2.argon2id });
    mockManager.findOne.mockResolvedValue(makeAgent({ status: AgentStatusENUM.REVOKED, sessionTokenHash: hash }));
    await expect(svc.verifyBearer(token, '1.2.3.4')).rejects.toThrow(/revoked/i);
  });

  it('returns agent context on valid token', async () => {
    const token = 'c'.repeat(64);
    const hash = await argon2.hash(token, { type: argon2.argon2id });
    mockManager.findOne.mockResolvedValue(makeAgent({ sessionTokenHash: hash }));
    const ctx: AgentContext = await svc.verifyBearer(token, '1.2.3.4');
    expect(ctx).toEqual(expect.objectContaining({ agentId: 'a-1', organizationId: 'org-1' }));
  });

  it('caches positive results — second call skips DB', async () => {
    const token = 'd'.repeat(64);
    const hash = await argon2.hash(token, { type: argon2.argon2id });
    mockManager.findOne.mockResolvedValue(makeAgent({ sessionTokenHash: hash }));
    await svc.verifyBearer(token, '1.2.3.4');
    await svc.verifyBearer(token, '1.2.3.4');
    expect(mockManager.findOne).toHaveBeenCalledTimes(1);
  });

  it('invalidates cache entry by agentId', async () => {
    const token = 'e'.repeat(64);
    const hash = await argon2.hash(token, { type: argon2.argon2id });
    mockManager.findOne.mockResolvedValue(makeAgent({ sessionTokenHash: hash }));
    await svc.verifyBearer(token, '1.2.3.4');
    svc.invalidate('a-1');
    await svc.verifyBearer(token, '1.2.3.4');
    expect(mockManager.findOne).toHaveBeenCalledTimes(2);
  });

  it('sweepExpired evicts an expired entry from BOTH maps (ASMISC-5)', async () => {
    const token = 'h'.repeat(64);
    const hash = await argon2.hash(token, { type: argon2.argon2id });
    mockManager.findOne.mockResolvedValue(makeAgent({ sessionTokenHash: hash }));
    await svc.verifyBearer(token, '1.2.3.4');

    const maps = svc as unknown as { cache: Map<string, unknown>; agentToCacheKey: Map<string, string> };
    expect(maps.cache.size).toBe(1);
    expect(maps.agentToCacheKey.size).toBe(1);

    // Sweep with a clock far past the TTL → both maps drained.
    svc.sweepExpired(Date.now() + 10 * 60 * 1000);
    expect(maps.cache.size).toBe(0);
    expect(maps.agentToCacheKey.size).toBe(0);

    // Next verify must hit the DB again (entry was actually evicted).
    await svc.verifyBearer(token, '1.2.3.4');
    expect(mockManager.findOne).toHaveBeenCalledTimes(2);
  });

  it('sweepExpired keeps a still-valid entry (ASMISC-5)', async () => {
    const token = 'i'.repeat(64);
    const hash = await argon2.hash(token, { type: argon2.argon2id });
    mockManager.findOne.mockResolvedValue(makeAgent({ sessionTokenHash: hash }));
    await svc.verifyBearer(token, '1.2.3.4');

    // Sweep at the current instant → the fresh entry's expiresAt is still in the future.
    svc.sweepExpired(Date.now());
    const maps = svc as unknown as { cache: Map<string, unknown> };
    expect(maps.cache.size).toBe(1);
    await svc.verifyBearer(token, '1.2.3.4');
    expect(mockManager.findOne).toHaveBeenCalledTimes(1); // served from cache
  });

  it('onModuleInit starts an unref()ed sweep timer; onModuleDestroy clears it (ASMISC-5)', () => {
    svc.onModuleInit();
    const timer = (svc as unknown as { sweepTimer: NodeJS.Timeout | null }).sweepTimer;
    expect(timer).not.toBeNull();
    svc.onModuleDestroy();
    expect((svc as unknown as { sweepTimer: NodeJS.Timeout | null }).sweepTimer).toBeNull();
  });

  it('enforces IP allowlist when set', async () => {
    const token = 'f'.repeat(64);
    const hash = await argon2.hash(token, { type: argon2.argon2id });
    mockManager.findOne.mockResolvedValue(makeAgent({ sessionTokenHash: hash, egressIpAllowlist: ['10.0.0.0/8'] }));
    await expect(svc.verifyBearer(token, '8.8.8.8')).rejects.toThrow(/ip/i);
    await expect(svc.verifyBearer(token, '10.0.0.5')).resolves.toBeTruthy();
  });

  it('checkIp allows an IP inside the CIDR allowlist and rejects one outside', () => {
    // Direct unit on checkIp — guards the ipaddr.js import surface (G5).
    // Under native ESM `import * as ipaddr` yields `ipaddr.parse === undefined`,
    // so this exercises the .parse / .parseCIDR / .match call chain end-to-end.
    const svcWithCheckIp = svc as unknown as { checkIp: (a: string[] | null, ip: string) => void };
    const check = (a: string[] | null, ip: string): void => {
      svcWithCheckIp.checkIp(a, ip);
    };
    expect(() => check(['10.0.0.0/8'], '10.1.2.3')).not.toThrow();
    expect(() => check(['10.0.0.0/8'], '8.8.8.8')).toThrow(/allowlist/i);
    // empty / null allowlist is a no-op (no parse call, no throw)
    expect(() => check(null, '8.8.8.8')).not.toThrow();
    expect(() => check([], '8.8.8.8')).not.toThrow();
  });

  it('deriveLookupKey is deterministic and keyed (not a plain hash of the token)', () => {
    const token = 'k'.repeat(64);
    const k1 = deriveLookupKey(token);
    const k2 = deriveLookupKey(token);
    expect(k1).toBe(k2);
    expect(k1).toMatch(/^[0-9a-f]{64}$/);
    expect(k1).not.toBe(token);
  });

  it('deriveLookupKey throws when neither AGENT_TOKEN_LOOKUP_SECRET nor JWT_ACCESS_SECRET is set', () => {
    const savedLookup = process.env.AGENT_TOKEN_LOOKUP_SECRET;
    const savedJwt = process.env.JWT_ACCESS_SECRET;
    delete process.env.AGENT_TOKEN_LOOKUP_SECRET;
    delete process.env.JWT_ACCESS_SECRET;
    try {
      expect(() => deriveLookupKey('x'.repeat(64))).toThrow(/must be set/i);
    } finally {
      // Restore env so other tests are not affected
      if (savedLookup !== undefined) process.env.AGENT_TOKEN_LOOKUP_SECRET = savedLookup;
      if (savedJwt !== undefined) process.env.JWT_ACCESS_SECRET = savedJwt;
    }
  });
});
