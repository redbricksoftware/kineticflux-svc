// svc/src/agents/services/agents.service.spec.ts
import { Test } from '@nestjs/testing';
import { ConflictException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { getRepositoryToken, getDataSourceToken } from '@nestjs/typeorm';
import { QueryFailedError } from 'typeorm';
import { Agent, AgentStatusENUM, SecretAccessLog } from '@kineticflux/shared-dto';
import { jest as jestEsm } from '@jest/globals';
import { keyFingerprint } from '../agentKeys.js';
import { AgentReplySealer, HpkeAgentReplySealer } from './agentReplySealer.service.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { agentSseSlotsKey } from '../../shared/sse/sseSlots.constants.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { AgentAuthService as AgentAuthServiceType } from './agentAuth.service.js';
import type { AgentsService as AgentsServiceType } from './agents.service.js';

// Argon2 is slow — replace with a fast in-test stub. `unstable_mockModule`
// lives on the '@jest/globals' jest object (not the ambient @types/jest one).
jestEsm.unstable_mockModule('argon2', () => ({
  hash: jest.fn((plain: string) => Promise.resolve(`hashed:${plain}`)),
  verify: jest.fn((hash: string, plain: string) => Promise.resolve(hash === `hashed:${plain}`)),
  argon2id: 2,
}));

const { AgentsService } = await import('./agents.service.js');
const { AgentAuthService, deriveLookupKey } = await import('./agentAuth.service.js');
const { SseSlotAccountingService } = await import('../../shared/sse/sseSlotAccounting.service.js');
const { KFEventEmitterV2: KFEventEmitterV2Cls } = await import('../../shared/events/kfEventEmitterV2.service.js');

/**
 * Return the `argIndex`-th argument of the `callIndex`-th call to a `jest.Mock`,
 * typed as the caller-declared shape — avoids the `no-unsafe-member-access`
 * cascade from reading `mock.calls[0][0].field` (calls is `any[][]`).
 */
function callArg<T>(fn: jest.Mock, argIndex = 0, callIndex = 0): T {
  const call = fn.mock.calls[callIndex] as unknown[] | undefined;
  if (!call) throw new Error(`callArg: mock has no call at index ${callIndex}`);
  return call[argIndex] as T;
}

// `emit` / `invalidate` exposed as plain jest.Mock handles so
// `expect(events.emit)` / `expect(auth.invalidate)` do not trip unbound-method
// (the class-method shape under jest.Mocked<T> does).
type EventsStub = KFEventEmitterV2 & { emit: jest.Mock };
type AuthStub = AgentAuthServiceType & { invalidate: jest.Mock };

/**
 * A Postgres unique-violation as TypeORM surfaces it — same shape
 * mcpServerManagement.service.spec.ts's `uniqueViolation` helper.
 */
function uniqueViolation(constraint: string): QueryFailedError {
  return Object.assign(new QueryFailedError('INSERT …', [], new Error('duplicate key value violates unique constraint')), { code: '23505', constraint });
}

const makeAgent = (overrides: Partial<Agent> = {}): Agent =>
  ({
    agentId: 'agent-1',
    organizationId: 'org-1',
    name: 'My Agent',
    description: null,
    status: AgentStatusENUM.PENDING_REGISTRATION,
    registrationTokenHash: null,
    registrationTokenExpiresAt: null,
    sessionTokenHash: null,
    lastConnectedAt: null,
    lastConnectedFromIp: null,
    lastDisconnectedAt: null,
    runsMaxConcurrent: 5,
    egressIpAllowlist: null,
    standardFields: {
      createdDate: new Date('2026-01-01'),
      updatedDate: new Date('2026-01-01'),
    },
    ...overrides,
  }) as Agent;

const KEY_SENT = Buffer.alloc(32, 7).toString('base64url');

describe('AgentsService', () => {
  let svc: AgentsServiceType;
  let agentsWrite: jest.Mocked<{ count: jest.Mock; save: jest.Mock; findOne: jest.Mock; update: jest.Mock; delete: jest.Mock; find: jest.Mock }>;
  let agentsRead: jest.Mocked<{ find: jest.Mock; findOne: jest.Mock; count: jest.Mock }>;
  let em: { findOne: jest.Mock; count: jest.Mock; update: jest.Mock; delete: jest.Mock };
  let dsQuery: jest.Mock;
  let dsManager: jest.Mocked<{ findOne: jest.Mock; existsBy: jest.Mock }>;
  let events: EventsStub;
  let auth: AuthStub;
  let liveMembers: jest.Mock;
  let redisPublish: jest.Mock;

  beforeEach(async () => {
    // Provide a test HMAC key so deriveLookupKey (called by rotateSessionToken)
    // does not throw in environments where neither secret is set.
    process.env.AGENT_TOKEN_LOOKUP_SECRET = 'test-hmac-key-for-unit-tests';
    agentsWrite = { count: jest.fn(), save: jest.fn(), findOne: jest.fn(), update: jest.fn(), delete: jest.fn(), find: jest.fn() };
    agentsRead = { find: jest.fn(), findOne: jest.fn(), count: jest.fn() };
    em = { findOne: jest.fn(), count: jest.fn().mockResolvedValue(0), update: jest.fn(), delete: jest.fn() };
    dsQuery = jest.fn().mockResolvedValue([]);
    dsManager = { existsBy: jest.fn().mockResolvedValue(true), findOne: jest.fn() };
    events = { emit: jest.fn() } as unknown as EventsStub;
    auth = { invalidate: jest.fn() } as unknown as AuthStub;
    liveMembers = jest.fn().mockResolvedValue(new Set());
    redisPublish = jest.fn().mockResolvedValue(1);

    const module = await Test.createTestingModule({
      providers: [
        AgentsService,
        { provide: getRepositoryToken(Agent), useValue: agentsWrite },
        { provide: getRepositoryToken(Agent, 'read'), useValue: agentsRead },
        { provide: getDataSourceToken(), useValue: { manager: dsManager, query: dsQuery, transaction: (run: (em: object) => Promise<unknown>) => run(em) } },
        { provide: KFEventEmitterV2Cls, useValue: events },
        { provide: AgentAuthService, useValue: auth },
        { provide: SseSlotAccountingService, useValue: { liveMembers } },
        { provide: getRepositoryToken(SecretAccessLog, 'read'), useValue: {} },
        { provide: AgentReplySealer, useClass: HpkeAgentReplySealer },
        { provide: SHARED_REDIS_CLIENT, useValue: { publish: redisPublish } },
      ],
    }).compile();

    svc = module.get<AgentsServiceType>(AgentsService);
  });

  afterEach(() => {
    delete process.env.AGENT_TOKEN_LOOKUP_SECRET;
  });

  // -----------------------------------------------------------------------
  // create()
  // -----------------------------------------------------------------------

  describe('create()', () => {
    it('generates and returns a plaintext OTT, never storing the plaintext', async () => {
      agentsWrite.count.mockResolvedValue(0);
      const saved = makeAgent({ agentId: 'new-id', status: AgentStatusENUM.PENDING_REGISTRATION });
      agentsWrite.save.mockResolvedValue(saved);

      const result = await svc.create('org-1', { name: 'My Agent' }, 'user-1');

      expect(result.agentId).toBe('new-id');
      expect(result.registrationToken).toHaveLength(64);
      // The hash stored is argon2-hashed, not plaintext
      const saveArg = callArg<Partial<Agent>>(agentsWrite.save);
      expect(saveArg.registrationTokenHash).toMatch(/^hashed:/);
      expect(saveArg.registrationTokenHash).not.toBe(result.registrationToken);
    });

    it('sets status PENDING_REGISTRATION and a 1-hour expiry', async () => {
      agentsWrite.count.mockResolvedValue(0);
      agentsWrite.save.mockResolvedValue(makeAgent({ agentId: 'a-1' }));
      const before = Date.now();

      await svc.create('org-1', { name: 'X' }, 'user-1');

      const saveArg = callArg<Partial<Agent>>(agentsWrite.save);
      expect(saveArg.status).toBe(AgentStatusENUM.PENDING_REGISTRATION);
      const expiryMs = (saveArg.registrationTokenExpiresAt as Date).getTime();
      expect(expiryMs).toBeGreaterThanOrEqual(before + 59 * 60 * 1000);
      expect(expiryMs).toBeLessThanOrEqual(before + 61 * 60 * 1000);
    });

    it('cliCommand contains agentId and placeholder, NOT the live token (redaction-bypass guard, Option C)', async () => {
      agentsWrite.count.mockResolvedValue(0);
      agentsWrite.save.mockResolvedValue(makeAgent({ agentId: 'cli-agent' }));

      const result = await svc.create('org-1', { name: 'X' }, 'user-1');

      expect(result.cliCommand).toContain('cli-agent');
      expect(result.cliCommand).toContain('<REGISTRATION_TOKEN>');
      // The live OTT must NOT appear in cliCommand — only in registrationToken
      expect(result.cliCommand).not.toContain(result.registrationToken);
    });

    it('enforces one-per-org: throws ConflictException if ACTIVE agent exists', async () => {
      agentsWrite.count.mockResolvedValue(1);

      await expect(svc.create('org-1', { name: 'X' }, 'user-1')).rejects.toBeInstanceOf(ConflictException);
      expect(agentsWrite.save).not.toHaveBeenCalled();
    });

    it('enforces one-per-org: throws ConflictException if PENDING agent exists', async () => {
      agentsWrite.count.mockResolvedValue(1);

      await expect(svc.create('org-1', { name: 'X' }, 'user-1')).rejects.toBeInstanceOf(ConflictException);
    });

    it('SVC-BUG-004: maps a concurrent-create DB unique-violation (23505) to the same ConflictException', async () => {
      // The count() pre-check race-loses: it observes 0, but a concurrent
      // request's INSERT commits first, so this save() hits the partial
      // unique index UQ_agents_org_active_pending (migration 1780510000000).
      agentsWrite.count.mockResolvedValue(0);
      agentsWrite.save.mockRejectedValue(uniqueViolation('UQ_agents_org_active_pending'));

      await expect(svc.create('org-1', { name: 'X' }, 'user-1')).rejects.toBeInstanceOf(ConflictException);
      await expect(svc.create('org-1', { name: 'X' }, 'user-1')).rejects.toMatchObject({
        message: expect.stringContaining('Revoke or delete it first') as string,
      });
    });

    it('SVC-BUG-004: a non-unique-violation save() error propagates unchanged (not swallowed as a 409)', async () => {
      agentsWrite.count.mockResolvedValue(0);
      const dbDown = new Error('connection terminated unexpectedly');
      agentsWrite.save.mockRejectedValue(dbDown);

      await expect(svc.create('org-1', { name: 'X' }, 'user-1')).rejects.toBe(dbDown);
    });

    it('emits agent.created event with correct payload', async () => {
      agentsWrite.count.mockResolvedValue(0);
      agentsWrite.save.mockResolvedValue(makeAgent({ agentId: 'evt-agent' }));

      await svc.create('org-1', { name: 'X' }, 'u-1');

      expect(events.emit).toHaveBeenCalledWith(
        'agent.created',
        expect.objectContaining({
          agentId: 'evt-agent',
          organizationId: 'org-1',
          actor: { userId: 'u-1' },
        }),
      );
    });
  });

  // -----------------------------------------------------------------------
  // list()
  // -----------------------------------------------------------------------

  describe('list()', () => {
    it('uses the read repo', async () => {
      agentsRead.find.mockResolvedValue([]);
      await svc.list('org-1');
      expect(agentsRead.find).toHaveBeenCalled();
      expect(agentsWrite.find).not.toHaveBeenCalled();
    });

    it('scopes by organizationId', async () => {
      agentsRead.find.mockResolvedValue([]);
      await svc.list('org-xyz');
      const call = callArg<{ where: { organizationId: string } }>(agentsRead.find);
      expect(call.where).toMatchObject({ organizationId: 'org-xyz' });
    });

    it('tells who holds a live connection, whatever the timestamps say, and nothing when that is unknown (web-057-05)', async () => {
      // The pod that held agent-dead was killed: nobody wrote its disconnect.
      const connectedLongAgo = { status: AgentStatusENUM.ACTIVE, lastConnectedAt: new Date('2026-01-01'), lastDisconnectedAt: null };
      agentsRead.find.mockResolvedValue([makeAgent({ agentId: 'agent-live', ...connectedLongAgo }), makeAgent({ agentId: 'agent-dead', ...connectedLongAgo })]);
      liveMembers.mockResolvedValue(new Set(['agent-live']));
      expect((await svc.list('org-1')).map((a) => a.connected)).toEqual([true, false]);
      expect(liveMembers).toHaveBeenCalledWith(agentSseSlotsKey('org-1'));

      agentsRead.findOne.mockResolvedValue(makeAgent({ agentId: 'agent-live', ...connectedLongAgo }));
      expect((await svc.findOne('org-1', 'agent-live')).connected).toBe(true);

      liveMembers.mockResolvedValue(null);
      expect((await svc.list('org-1')).map((a) => a.connected)).toEqual([undefined, undefined]);
    });

    it('returns safe shapes — no token hashes', async () => {
      const agent = makeAgent({
        status: AgentStatusENUM.ACTIVE,
        registrationTokenHash: 'SECRET_HASH',
        sessionTokenHash: 'SESSION_HASH',
      });
      agentsRead.find.mockResolvedValue([agent]);

      const result = await svc.list('org-1');

      expect(result).toHaveLength(1);
      expect((result[0] as unknown as Record<string, unknown>)['registrationTokenHash']).toBeUndefined();
      expect((result[0] as unknown as Record<string, unknown>)['sessionTokenHash']).toBeUndefined();
    });
  });

  // -----------------------------------------------------------------------
  // findOne()
  // -----------------------------------------------------------------------

  describe('findOne()', () => {
    it('uses read repo and scopes by org + agentId', async () => {
      agentsRead.findOne.mockResolvedValue(makeAgent());
      await svc.findOne('org-1', 'agent-1');
      expect(agentsRead.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { agentId: 'agent-1', organizationId: 'org-1' },
        }),
      );
    });

    it('throws NotFoundException when not found', async () => {
      agentsRead.findOne.mockResolvedValue(null);
      await expect(svc.findOne('org-1', 'missing')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('strips token hashes from the response', async () => {
      const agent = makeAgent({ registrationTokenHash: 'hash', sessionTokenHash: 'shash' });
      agentsRead.findOne.mockResolvedValue(agent);

      const result = await svc.findOne('org-1', 'agent-1');

      expect((result as unknown as Record<string, unknown>)['registrationTokenHash']).toBeUndefined();
      expect((result as unknown as Record<string, unknown>)['sessionTokenHash']).toBeUndefined();
    });
  });

  // -----------------------------------------------------------------------
  // register()
  // -----------------------------------------------------------------------

  describe('register()', () => {
    const validToken = 'a'.repeat(64);
    const validHash = `hashed:${'a'.repeat(64)}`;
    const futureExpiry = new Date(Date.now() + 60_000);

    it('consumes OTT and returns a plaintext session token', async () => {
      const agent = makeAgent({
        status: AgentStatusENUM.PENDING_REGISTRATION,
        registrationTokenHash: validHash,
        registrationTokenExpiresAt: futureExpiry,
      });
      dsManager.findOne.mockResolvedValue(agent);
      agentsWrite.update.mockResolvedValue({});

      const result = await svc.register({ agentId: 'agent-1', registrationToken: validToken }, '10.0.0.1');

      expect(result.sessionToken).toHaveLength(64);
      expect(result.agentId).toBe('agent-1');
      // sseUrl must advertise the real route (/agent/stream), not the
      // non-existent /agents/:agentId/stream — the agent is identified by its
      // bearer session token, so there is no agentId path segment.
      expect(result.sseUrl).toMatch(/\/agent\/stream$/);
      expect(result.sseUrl).not.toContain('/agents/');
    });

    it('gives no session when another request has used the token, or a revoke came in between (svc-004-07)', async () => {
      dsManager.findOne.mockResolvedValue(makeAgent({ registrationTokenHash: validHash, registrationTokenExpiresAt: futureExpiry }));
      agentsWrite.update.mockResolvedValue({ affected: 0 });

      await expect(svc.register({ agentId: 'agent-1', registrationToken: validToken }, '10.0.0.1')).rejects.toBeInstanceOf(UnauthorizedException);

      expect(callArg(agentsWrite.update)).toEqual({ agentId: 'agent-1', organizationId: 'org-1', status: AgentStatusENUM.PENDING_REGISTRATION, registrationTokenHash: validHash });
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('stores a hash of the session token, not plaintext', async () => {
      const agent = makeAgent({
        status: AgentStatusENUM.PENDING_REGISTRATION,
        registrationTokenHash: validHash,
        registrationTokenExpiresAt: futureExpiry,
      });
      dsManager.findOne.mockResolvedValue(agent);
      agentsWrite.update.mockResolvedValue({});

      const result = await svc.register({ agentId: 'agent-1', registrationToken: validToken }, '10.0.0.1');

      const updateArg = callArg<Partial<Agent>>(agentsWrite.update, 1);
      expect(updateArg.sessionTokenHash).toMatch(/^hashed:/);
      expect(updateArg.sessionTokenHash).not.toBe(result.sessionToken);
    });

    it('populates the tokenLookupKey index on register (H12)', async () => {
      const agent = makeAgent({
        status: AgentStatusENUM.PENDING_REGISTRATION,
        registrationTokenHash: validHash,
        registrationTokenExpiresAt: futureExpiry,
      });
      dsManager.findOne.mockResolvedValue(agent);
      agentsWrite.update.mockResolvedValue({});

      const result = await svc.register({ agentId: 'agent-1', registrationToken: validToken }, '10.0.0.1');

      const updateArg = callArg<Partial<Agent>>(agentsWrite.update, 1);
      expect(updateArg.tokenLookupKey).toEqual(deriveLookupKey(result.sessionToken));
      expect(updateArg.tokenLookupKey).not.toBe(result.sessionToken);
    });

    it('clears registration token fields on success', async () => {
      const agent = makeAgent({
        status: AgentStatusENUM.PENDING_REGISTRATION,
        registrationTokenHash: validHash,
        registrationTokenExpiresAt: futureExpiry,
      });
      dsManager.findOne.mockResolvedValue(agent);
      agentsWrite.update.mockResolvedValue({});

      await svc.register({ agentId: 'agent-1', registrationToken: validToken }, '10.0.0.1');

      const updateArg = callArg<Partial<Agent>>(agentsWrite.update, 1);
      expect(updateArg.registrationTokenHash).toBeNull();
      expect(updateArg.registrationTokenExpiresAt).toBeNull();
      expect(updateArg.status).toBe(AgentStatusENUM.ACTIVE);
    });

    it('rejects wrong status (ACTIVE)', async () => {
      dsManager.findOne.mockResolvedValue(makeAgent({ status: AgentStatusENUM.ACTIVE, registrationTokenHash: validHash, registrationTokenExpiresAt: futureExpiry }));
      await expect(svc.register({ agentId: 'agent-1', registrationToken: validToken }, '1.2.3.4')).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('rejects wrong status (REVOKED)', async () => {
      dsManager.findOne.mockResolvedValue(makeAgent({ status: AgentStatusENUM.REVOKED, registrationTokenHash: validHash, registrationTokenExpiresAt: futureExpiry }));
      await expect(svc.register({ agentId: 'agent-1', registrationToken: validToken }, '1.2.3.4')).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('rejects a bad OTT', async () => {
      const agent = makeAgent({
        status: AgentStatusENUM.PENDING_REGISTRATION,
        registrationTokenHash: validHash,
        registrationTokenExpiresAt: futureExpiry,
      });
      dsManager.findOne.mockResolvedValue(agent);
      await expect(svc.register({ agentId: 'agent-1', registrationToken: 'b'.repeat(64) }, '1.2.3.4')).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('rejects an expired OTT — without calling argon2.verify (timing side-channel guard)', async () => {
      // The expiry check must happen BEFORE argon2.verify so an attacker cannot
      // extend their verification window by submitting expired tokens repeatedly.
      const agent = makeAgent({
        status: AgentStatusENUM.PENDING_REGISTRATION,
        registrationTokenHash: validHash,
        registrationTokenExpiresAt: new Date(Date.now() - 1000), // expired
      });
      dsManager.findOne.mockResolvedValue(agent);
      const argon2Mod = await import('argon2');
      const verifySpy = jest.spyOn(argon2Mod, 'verify');
      // Clear any calls from prior tests in this describe block
      verifySpy.mockClear();

      await expect(svc.register({ agentId: 'agent-1', registrationToken: validToken }, '1.2.3.4')).rejects.toBeInstanceOf(UnauthorizedException);

      // Argon2 verify must NOT have been called — the expiry gate comes first.
      expect(verifySpy).not.toHaveBeenCalled();
    });

    it('rejects when agent not found', async () => {
      dsManager.findOne.mockResolvedValue(null);
      await expect(svc.register({ agentId: 'missing', registrationToken: validToken }, '1.2.3.4')).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('emits agent.registered event', async () => {
      const agent = makeAgent({
        status: AgentStatusENUM.PENDING_REGISTRATION,
        registrationTokenHash: validHash,
        registrationTokenExpiresAt: futureExpiry,
      });
      dsManager.findOne.mockResolvedValue(agent);
      agentsWrite.update.mockResolvedValue({});

      await svc.register({ agentId: 'agent-1', registrationToken: validToken }, '10.0.0.1');

      expect(events.emit).toHaveBeenCalledWith(
        'agent.registered',
        expect.objectContaining({
          agentId: 'agent-1',
          organizationId: 'org-1',
          sourceIp: '10.0.0.1',
        }),
      );
      expect(events.emit).not.toHaveBeenCalledWith('agent.registered', expect.objectContaining({ keyFingerprint: expect.anything() as unknown }));
    });

    it.each([
      [true, { keyFingerprint: keyFingerprint(KEY_SENT) }],
      [false, {}],
    ])('agent.registered names the key that came with it, if it was taken: %s (svc-1016-04)', async (registrationBringsKey, named) => {
      dsManager.findOne.mockResolvedValue(makeAgent({ status: AgentStatusENUM.PENDING_REGISTRATION, registrationTokenHash: validHash, registrationTokenExpiresAt: futureExpiry, registrationBringsKey }));
      agentsWrite.update.mockResolvedValue({});
      await svc.register({ agentId: 'agent-1', registrationToken: validToken }, '10.0.0.1', KEY_SENT);
      expect(events.emit).toHaveBeenLastCalledWith('agent.registered', { agentId: 'agent-1', organizationId: 'org-1', sourceIp: '10.0.0.1', ...named });
    });
  });

  // -----------------------------------------------------------------------
  // regenerateRegistrationToken()
  // -----------------------------------------------------------------------

  describe('regenerateRegistrationToken()', () => {
    it('generates a new OTT and extends expiry for PENDING_REGISTRATION agent', async () => {
      agentsWrite.findOne.mockResolvedValue(makeAgent({ agentId: 'agent-1', status: AgentStatusENUM.PENDING_REGISTRATION }));
      agentsWrite.update.mockResolvedValue({});
      const before = Date.now();

      const result = await svc.regenerateRegistrationToken('org-1', 'agent-1', 'u-1');

      expect(result.registrationToken).toHaveLength(64);
      const expiryMs = result.registrationTokenExpiresAt.getTime();
      expect(expiryMs).toBeGreaterThanOrEqual(before + 59 * 60 * 1000);

      const updateArg = callArg<Partial<Agent>>(agentsWrite.update, 1);
      expect(updateArg.registrationTokenHash).toMatch(/^hashed:/);
    });

    it('leaves an agent alone that has registered in between (svc-004-07)', async () => {
      agentsWrite.findOne.mockResolvedValue(makeAgent());
      agentsWrite.update.mockResolvedValue({ affected: 0 });
      await expect(svc.regenerateRegistrationToken('org-1', 'agent-1', 'u-1')).rejects.toBeInstanceOf(ConflictException);
      expect(callArg(agentsWrite.update)).toMatchObject({ status: AgentStatusENUM.PENDING_REGISTRATION });
    });

    it('throws ConflictException when agent is ACTIVE', async () => {
      agentsWrite.findOne.mockResolvedValue(makeAgent({ status: AgentStatusENUM.ACTIVE }));
      await expect(svc.regenerateRegistrationToken('org-1', 'agent-1', 'u-1')).rejects.toBeInstanceOf(ConflictException);
    });

    it('throws ConflictException when agent is REVOKED', async () => {
      agentsWrite.findOne.mockResolvedValue(makeAgent({ status: AgentStatusENUM.REVOKED }));
      await expect(svc.regenerateRegistrationToken('org-1', 'agent-1', 'u-1')).rejects.toBeInstanceOf(ConflictException);
    });

    it('throws NotFoundException when agent not found', async () => {
      agentsWrite.findOne.mockResolvedValue(null);
      await expect(svc.regenerateRegistrationToken('org-1', 'missing', 'u-1')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('includes organizationId in the update where-clause (defense-in-depth #13a)', async () => {
      agentsWrite.findOne.mockResolvedValue(makeAgent({ agentId: 'agent-1', status: AgentStatusENUM.PENDING_REGISTRATION }));
      agentsWrite.update.mockResolvedValue({});

      await svc.regenerateRegistrationToken('org-1', 'agent-1', 'u-1');

      const whereArg = callArg<{ agentId: string; organizationId: string }>(agentsWrite.update, 0);
      expect(whereArg).toMatchObject({ agentId: 'agent-1', organizationId: 'org-1' });
    });

    it('cliCommand contains agentId and placeholder, NOT the live token (redaction-bypass guard, Option C)', async () => {
      agentsWrite.findOne.mockResolvedValue(makeAgent({ agentId: 'agent-1', status: AgentStatusENUM.PENDING_REGISTRATION }));
      agentsWrite.update.mockResolvedValue({});

      const result = await svc.regenerateRegistrationToken('org-1', 'agent-1', 'u-1');

      expect(result.cliCommand).toContain('agent-1');
      expect(result.cliCommand).toContain('<REGISTRATION_TOKEN>');
      // The live OTT must NOT appear in cliCommand — only in registrationToken
      expect(result.cliCommand).not.toContain(result.registrationToken);
    });

    it('emits agent.registration_token_regenerated (distinct from agent.created)', async () => {
      agentsWrite.findOne.mockResolvedValue(makeAgent({ agentId: 'agent-1', status: AgentStatusENUM.PENDING_REGISTRATION }));
      agentsWrite.update.mockResolvedValue({});

      await svc.regenerateRegistrationToken('org-1', 'agent-1', 'u-1');

      expect(events.emit).toHaveBeenCalledWith('agent.registration_token_regenerated', expect.objectContaining({ agentId: 'agent-1', organizationId: 'org-1', actor: { userId: 'u-1' } }));
      // Must NOT reuse agent.created (see W13 — separate event name for auditability)
      expect(events.emit).not.toHaveBeenCalledWith('agent.created', expect.anything());
    });
  });

  // -----------------------------------------------------------------------
  // revoke()
  // -----------------------------------------------------------------------

  describe('revoke()', () => {
    it('sets status REVOKED and clears sessionTokenHash', async () => {
      agentsWrite.findOne.mockResolvedValue(makeAgent({ agentId: 'agent-1', status: AgentStatusENUM.ACTIVE }));
      agentsWrite.update.mockResolvedValue({});

      await svc.revoke('org-1', 'agent-1', 'u-1');

      const updateArg = callArg<Partial<Agent>>(agentsWrite.update, 1);
      expect(updateArg.status).toBe(AgentStatusENUM.REVOKED);
      expect(updateArg.sessionTokenHash).toBeNull();
      expect(updateArg.tokenLookupKey).toBeNull();
    });

    it('calls auth.invalidate with the agentId', async () => {
      agentsWrite.findOne.mockResolvedValue(makeAgent({ agentId: 'agent-1', status: AgentStatusENUM.ACTIVE }));
      agentsWrite.update.mockResolvedValue({});

      await svc.revoke('org-1', 'agent-1', 'u-1');

      expect(auth.invalidate).toHaveBeenCalledWith('agent-1');
    });

    it('emits agent.revoked event', async () => {
      agentsWrite.findOne.mockResolvedValue(makeAgent({ agentId: 'agent-1' }));
      agentsWrite.update.mockResolvedValue({});

      await svc.revoke('org-1', 'agent-1', 'u-1');

      expect(events.emit).toHaveBeenCalledWith(
        'agent.revoked',
        expect.objectContaining({
          agentId: 'agent-1',
          organizationId: 'org-1',
          actor: { userId: 'u-1' },
        }),
      );
    });

    it('throws NotFoundException when agent not found', async () => {
      agentsWrite.findOne.mockResolvedValue(null);
      await expect(svc.revoke('org-1', 'missing', 'u-1')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('includes organizationId in the update where-clause (defense-in-depth #13a)', async () => {
      agentsWrite.findOne.mockResolvedValue(makeAgent({ agentId: 'agent-1', status: AgentStatusENUM.ACTIVE }));
      agentsWrite.update.mockResolvedValue({});

      await svc.revoke('org-1', 'agent-1', 'u-1');

      const whereArg = callArg<{ agentId: string; organizationId: string }>(agentsWrite.update, 0);
      expect(whereArg).toMatchObject({ agentId: 'agent-1', organizationId: 'org-1' });
    });
  });

  // -----------------------------------------------------------------------
  // rotateSessionToken()
  // -----------------------------------------------------------------------

  describe('rotateSessionToken()', () => {
    it('generates and returns a new session token, replacing the hash', async () => {
      agentsWrite.findOne.mockResolvedValue(makeAgent({ agentId: 'agent-1', status: AgentStatusENUM.ACTIVE, sessionTokenHash: 'old-hash' }));
      agentsWrite.update.mockResolvedValue({});

      const result = await svc.rotateSessionToken('org-1', 'agent-1', 'u-1');

      expect(result.sessionToken).toHaveLength(64);
      const updateArg = callArg<Partial<Agent>>(agentsWrite.update, 1);
      expect(updateArg.sessionTokenHash).toMatch(/^hashed:/);
      expect(updateArg.sessionTokenHash).not.toBe(result.sessionToken);
      expect(updateArg.tokenLookupKey).toEqual(deriveLookupKey(result.sessionToken));
    });

    it('throws ConflictException when agent is not ACTIVE', async () => {
      agentsWrite.findOne.mockResolvedValue(makeAgent({ status: AgentStatusENUM.PENDING_REGISTRATION }));
      await expect(svc.rotateSessionToken('org-1', 'agent-1', 'u-1')).rejects.toBeInstanceOf(ConflictException);
    });

    it('includes organizationId in the update where-clause (defense-in-depth #13a)', async () => {
      agentsWrite.findOne.mockResolvedValue(makeAgent({ agentId: 'agent-1', status: AgentStatusENUM.ACTIVE }));
      agentsWrite.update.mockResolvedValue({});

      await svc.rotateSessionToken('org-1', 'agent-1', 'u-1');

      const whereArg = callArg<{ agentId: string; organizationId: string }>(agentsWrite.update, 0);
      expect(whereArg).toMatchObject({ agentId: 'agent-1', organizationId: 'org-1' });
    });

    it('emits agent.sessionrotated event', async () => {
      agentsWrite.findOne.mockResolvedValue(makeAgent({ agentId: 'agent-1', status: AgentStatusENUM.ACTIVE }));
      agentsWrite.update.mockResolvedValue({});

      await svc.rotateSessionToken('org-1', 'agent-1', 'u-1');

      expect(events.emit).toHaveBeenCalledWith(
        'agent.sessionrotated',
        expect.objectContaining({
          agentId: 'agent-1',
          organizationId: 'org-1',
          actor: { userId: 'u-1' },
        }),
      );
    });
  });

  // -----------------------------------------------------------------------
  // delete()
  // -----------------------------------------------------------------------

  // What becomes of the flows is tested on Postgres, in agentsDelete.int-spec.ts.
  describe('delete()', () => {
    it('ends the cached token here and tells the other servers, then says that it is deleted (svc-004-10)', async () => {
      em.findOne.mockResolvedValue(makeAgent({ agentId: 'agent-1' }));

      await svc.delete('org-1', 'agent-1', 'u-1');

      expect(em.delete).toHaveBeenCalledWith(Agent, { agentId: 'agent-1', organizationId: 'org-1' });
      expect(auth.invalidate).toHaveBeenCalledWith('agent-1');
      expect(dsQuery).toHaveBeenCalledWith('SELECT pg_notify($1, $2)', ['agent_changes', '{"kind":"deleted","agentId":"agent-1"}']);
      expect(redisPublish).toHaveBeenCalledWith('kf:agent_changes', '{"kind":"deleted","agentId":"agent-1"}');
      expect(events.emit).toHaveBeenCalledWith('agent.deleted', { agentId: 'agent-1', organizationId: 'org-1', actor: { userId: 'u-1' } });
    });

    it('throws ConflictException when flows reference the agent', async () => {
      em.findOne.mockResolvedValue(makeAgent({ agentId: 'agent-1' }));
      em.count.mockResolvedValue(2);

      await expect(svc.delete('org-1', 'agent-1', 'u-1')).rejects.toBeInstanceOf(ConflictException);
      expect(em.delete).not.toHaveBeenCalled();
      expect(auth.invalidate).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when agent not found', async () => {
      em.findOne.mockResolvedValue(null);
      await expect(svc.delete('org-1', 'missing', 'u-1')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  it.each([
    ['revoke', 'revoked'],
    ['rotateSessionToken', 'token_rotated'],
  ] as const)('%s is stored, then the cache ends here and on all servers (svc-002-08, svc-004-09)', async (action, kind) => {
    agentsWrite.findOne.mockResolvedValue(makeAgent({ agentId: 'agent-1', status: AgentStatusENUM.ACTIVE }));
    dsQuery.mockRejectedValue(new Error('connection lost')); // the change holds all the same
    await svc[action]('org-1', 'agent-1', 'u-1');
    expect(dsQuery.mock.calls).toEqual([['SELECT pg_notify($1, $2)', ['agent_changes', JSON.stringify({ kind, agentId: 'agent-1' })]]]);
    expect(redisPublish).toHaveBeenCalledWith('kf:agent_changes', JSON.stringify({ kind, agentId: 'agent-1' }));
    const [stored] = agentsWrite.update.mock.invocationCallOrder;
    const [ended] = (auth.invalidate as jest.Mock).mock.invocationCallOrder;
    expect(stored).toBeLessThan(ended);
    expect(ended).toBeLessThan(dsQuery.mock.invocationCallOrder[0]);
  });
});
