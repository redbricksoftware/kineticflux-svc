// svc/src/agents/services/agentAuth.service.spec.ts
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { Agent, AgentStatusENUM } from '@kineticflux/shared-dto';
import { createHmac } from 'node:crypto';
import { AgentAuthService, AgentContext, deriveLookupKey } from './agentAuth.service.js';
import * as argon2 from 'argon2';

describe('AgentAuthService', () => {
  let svc: AgentAuthService;
  let mockManager: { findOne: jest.Mock<Promise<Agent | null>, [unknown, unknown]>; find: jest.Mock; existsBy: jest.Mock };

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
    mockManager = { findOne: jest.fn<Promise<Agent | null>, [unknown, unknown]>(), find: jest.fn(), existsBy: jest.fn().mockResolvedValue(true) };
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

  it('does not keep a token that was revoked while it was looked up (svc-002-08)', async () => {
    const token = 'h'.repeat(64);
    const before = makeAgent({ sessionTokenHash: await argon2.hash(token, { type: argon2.argon2id }) });
    mockManager.findOne.mockResolvedValueOnce(before).mockResolvedValue(null);
    const looking = svc.verifyBearer(token, '1.2.3.4');
    svc.invalidate('a-1');
    await looking;
    await expect(svc.verifyBearer(token, '1.2.3.4')).rejects.toThrow('invalid token');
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

  it('rejects the agent of a deleted organization, and does not remember it as good (svc-962-04)', async () => {
    const token = 'k'.repeat(64);
    mockManager.findOne.mockResolvedValue(makeAgent({ sessionTokenHash: await argon2.hash(token, { type: argon2.argon2id }) }));
    mockManager.existsBy.mockResolvedValue(false);
    await expect(svc.verifyBearer(token, '1.2.3.4')).rejects.toThrow(/deleted/);
    await expect(svc.verifyBearer(token, '1.2.3.4')).rejects.toThrow(/deleted/);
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

  it('bypassCache skips warm cache and evicts the cached entry when revoked', async () => {
    const token = 'm'.repeat(64);
    const hash = await argon2.hash(token, { type: argon2.argon2id });
    mockManager.findOne.mockResolvedValueOnce(makeAgent({ sessionTokenHash: hash })).mockResolvedValueOnce(null);

    await svc.verifyBearer(token, '1.2.3.4');
    await expect(svc.verifyBearer(token, '1.2.3.4', { bypassCache: true })).rejects.toThrow('invalid token');
    expect(mockManager.findOne).toHaveBeenCalledTimes(2);

    // Subsequent non-bypass call must also miss cache and fail
    mockManager.findOne.mockResolvedValueOnce(null);
    await expect(svc.verifyBearer(token, '1.2.3.4')).rejects.toThrow('invalid token');
    expect(mockManager.findOne).toHaveBeenCalledTimes(3);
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

  it('invalidateAll: every token is looked up again, also one that is being looked up (svc-002-08)', async () => {
    const token = 'e'.repeat(64);
    const hash = await argon2.hash(token, { type: argon2.argon2id });
    mockManager.findOne.mockResolvedValue(makeAgent({ sessionTokenHash: hash }));
    const first = svc.verifyBearer(token, '1.2.3.4');
    svc.invalidateAll();
    await first;
    await svc.verifyBearer(token, '1.2.3.4');
    svc.invalidateAll();
    await svc.verifyBearer(token, '1.2.3.4');
    expect(mockManager.findOne).toHaveBeenCalledTimes(3);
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

  it('treats an entry without a prefix as a single host (svc-002-01, svc-004-12)', () => {
    // The column is inet[], and Postgres prints a full-length host without its
    // /32 or /128, so '203.0.113.5/32' is read back as '203.0.113.5'.
    const svcWithCheckIp = svc as unknown as { checkIp: (a: string[] | null, ip: string) => void };
    const check = (a: string[] | null, ip: string): void => {
      svcWithCheckIp.checkIp(a, ip);
    };
    expect(() => check(['203.0.113.5'], '203.0.113.5')).not.toThrow();
    expect(() => check(['203.0.113.5'], '203.0.113.6')).toThrow(/allowlist/i);
    expect(() => check(['2001:db8::1'], '2001:db8:0:0::1')).not.toThrow();
    expect(() => check(['2001:db8::1'], '2001:db8::2')).toThrow(/allowlist/i);
    // A malformed entry still matches nothing, and does not hide a good one.
    expect(() => check(['nonsense', '203.0.113.5'], '203.0.113.5')).not.toThrow();
    expect(() => check(['nonsense'], '203.0.113.5')).toThrow(/allowlist/i);
  });

  it('matches an IPv4 client that a dual-stack socket reports as ::ffff:a.b.c.d (svc-002-02)', () => {
    const svcWithCheckIp = svc as unknown as { checkIp: (a: string[] | null, ip: string) => void };
    const check = (a: string[] | null, ip: string): void => {
      svcWithCheckIp.checkIp(a, ip);
    };
    expect(() => check(['203.0.113.5'], '::ffff:203.0.113.5')).not.toThrow();
    expect(() => check(['203.0.113.0/24'], '::ffff:cb00:7105')).not.toThrow();
    expect(() => check(['203.0.113.0/24'], '::ffff:203.0.114.5')).toThrow(/allowlist/i);
    // An entry written in the mapped form keeps matching.
    expect(() => check(['::ffff:203.0.113.0/120'], '::ffff:203.0.113.5')).not.toThrow();
    // A plain IPv6 address is not one of these.
    expect(() => check(['203.0.113.5'], '::cb00:7105')).toThrow(/allowlist/i);
  });

  it('SVC-BUG-007: an unparseable source IP is denied (401), not surfaced as a 500', () => {
    const svcWithCheckIp = svc as unknown as { checkIp: (a: string[] | null, ip: string) => void };
    const check = (a: string[] | null, ip: string): void => {
      svcWithCheckIp.checkIp(a, ip);
    };
    // With a non-empty allowlist, an empty/malformed source IP must throw the same
    // 'ip not in allowlist' UnauthorizedException rather than an opaque ipaddr error.
    expect(() => check(['10.0.0.0/8'], '')).toThrow(/allowlist/i);
    expect(() => check(['10.0.0.0/8'], 'not-an-ip')).toThrow(/allowlist/i);
    // ...but only when there IS an allowlist — an empty allowlist stays a no-op.
    expect(() => check(null, '')).not.toThrow();
  });

  it('deriveLookupKey is deterministic and keyed (not a plain hash of the token)', () => {
    const token = 'k'.repeat(64);
    const k1 = deriveLookupKey(token);
    const k2 = deriveLookupKey(token);
    expect(k1).toBe(k2);
    expect(k1).toMatch(/^[0-9a-f]{64}$/);
    expect(k1).not.toBe(token);
  });

  // ASMISC-17: AGENT_TOKEN_LOOKUP_SECRET is independently required in deployed
  // envs (no JWT_ACCESS_SECRET fallback). Dev falls back to a fixed local default.
  it('deriveLookupKey does NOT fall back to JWT_ACCESS_SECRET', () => {
    const savedLookup = process.env.AGENT_TOKEN_LOOKUP_SECRET;
    const savedJwt = process.env.JWT_ACCESS_SECRET;
    delete process.env.AGENT_TOKEN_LOOKUP_SECRET;
    process.env.JWT_ACCESS_SECRET = 'jwt-signing-key-must-not-be-reused';
    try {
      // Compute the key with only the JWT secret set (dev env → uses dev default,
      // NOT the JWT secret). The result must differ from an HMAC keyed by the JWT
      // secret, proving the cross-domain fallback is gone.
      const got = deriveLookupKey('x'.repeat(64));
      const ifFellBackToJwt = createHmac('sha256', 'jwt-signing-key-must-not-be-reused').update('x'.repeat(64)).digest('hex');
      expect(got).not.toBe(ifFellBackToJwt);
    } finally {
      if (savedLookup !== undefined) process.env.AGENT_TOKEN_LOOKUP_SECRET = savedLookup;
      if (savedJwt !== undefined) process.env.JWT_ACCESS_SECRET = savedJwt;
      else delete process.env.JWT_ACCESS_SECRET;
    }
  });

  it('deriveLookupKey throws in a deployed env (NODE_ENV=production) when AGENT_TOKEN_LOOKUP_SECRET is absent', () => {
    const savedLookup = process.env.AGENT_TOKEN_LOOKUP_SECRET;
    const savedNodeEnv = process.env.NODE_ENV;
    delete process.env.AGENT_TOKEN_LOOKUP_SECRET;
    process.env.NODE_ENV = 'production';
    try {
      expect(() => deriveLookupKey('x'.repeat(64))).toThrow(/must be set in deployed/i);
    } finally {
      if (savedLookup !== undefined) process.env.AGENT_TOKEN_LOOKUP_SECRET = savedLookup;
      if (savedNodeEnv !== undefined) process.env.NODE_ENV = savedNodeEnv;
      else delete process.env.NODE_ENV;
    }
  });

  it('deriveLookupKey uses a fixed dev default when unset in a non-deployed env', () => {
    const savedLookup = process.env.AGENT_TOKEN_LOOKUP_SECRET;
    delete process.env.AGENT_TOKEN_LOOKUP_SECRET;
    try {
      // NODE_ENV=test (set by the test harness) is non-deployed → no throw.
      expect(() => deriveLookupKey('y'.repeat(64))).not.toThrow();
      expect(deriveLookupKey('y'.repeat(64))).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      if (savedLookup !== undefined) process.env.AGENT_TOKEN_LOOKUP_SECRET = savedLookup;
    }
  });

  // SVC-SEC-009 (Phase-1 W2.1 review): isDeployedEnv() is a fail-safe
  // allowlist — only an EXPLICIT, normalized NODE_ENV=development/test is
  // non-deployed. An UNSET NODE_ENV now counts as deployed, so it must throw
  // here exactly like NODE_ENV=production, not silently fall back to the dev
  // default. (Contract confirmed in review: dev ergonomics are unaffected
  // because .env/.env.example ship NODE_ENV=development on line 1.)
  it('[SVC-SEC-009] deriveLookupKey throws when NODE_ENV is UNSET and AGENT_TOKEN_LOOKUP_SECRET is absent', () => {
    const savedLookup = process.env.AGENT_TOKEN_LOOKUP_SECRET;
    const savedNodeEnv = process.env.NODE_ENV;
    delete process.env.AGENT_TOKEN_LOOKUP_SECRET;
    delete process.env.NODE_ENV;
    try {
      expect(() => deriveLookupKey('z'.repeat(64))).toThrow(/must be set in deployed/i);
    } finally {
      if (savedLookup !== undefined) process.env.AGENT_TOKEN_LOOKUP_SECRET = savedLookup;
      if (savedNodeEnv !== undefined) process.env.NODE_ENV = savedNodeEnv;
      else delete process.env.NODE_ENV;
    }
  });
});
