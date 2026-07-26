// svc/src/mcp-servers/services/mcpServerManagement.service.spec.ts
import { Test } from '@nestjs/testing';
import { BadRequestException, ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { QueryFailedError } from 'typeorm';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { McpServerFlow } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.entity';
import { McpServerToolName } from '@kineticflux/shared-dto/mcp-server/mcpServerToolName.entity';
import { MCP_FLOW_INELIGIBILITY_REASONS } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.constants';
import { FlowIoTypeENUM } from '@kineticflux/shared-dto/enums/flowIo.enum';
import { MCP_SERVER_SLUG_REGEX } from '@kineticflux/shared-dto/mcp-server/mcpServer.constants';
import { McpServerModeENUM } from '@kineticflux/shared-dto/enums/mcpServer.enum';
import { McpServerFlowKindENUM } from '@kineticflux/shared-dto/enums/mcpServerFlow.enum';
import { Flow } from '@kineticflux/shared-dto/runs/flow.entity';
import { FlowVersion } from '@kineticflux/shared-dto/runs/flowVersion.entity';
import { OAuthClient } from '@kineticflux/shared-dto/oauth/oauthClient.entity';
import { OAuthClientKindENUM } from '@kineticflux/shared-dto/enums/oauthClient.enum';
import { MCP_GET_RUN_RESULT_TOOL, MCP_LIST_RUNS_TOOL } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.constants';
import { MCP_SERVER_EVENTS } from '../events/mcpServer.events.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { OAuthClientService } from '../../oauth/services/oauthClient.service.js';
import { McpServerToolsetService } from './mcpServerToolset.service.js';
import { McpServerManagementService, suggestSlug } from './mcpServerManagement.service.js';

// --- fixture builders ------------------------------------------------------

const ORG = 'org-1';
const OTHER_ORG = 'org-2';
const USER = 'user-1';

function makeServer(overrides: Partial<McpServer> = {}): McpServer {
  return {
    mcpServerId: 'server-1',
    organizationId: ORG,
    name: 'HR Tools',
    slug: 'hr-tools',
    description: null,
    mode: McpServerModeENUM.SELECTED,
    syncTimeoutMs: 30000,
    isEnabled: true,
    createdBy: USER,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  } as McpServer;
}

function makeFlow(overrides: Partial<Flow> = {}): Flow {
  return {
    flowId: 'flow-1',
    organizationId: ORG,
    name: 'Get Worker',
    description: null,
    publishedVersionId: null,
    ...overrides,
  } as Flow;
}

function makeVersion(overrides: Partial<FlowVersion> = {}): FlowVersion {
  return {
    flowVersionId: 'version-1',
    flowId: 'flow-1',
    flowInterface: { inputs: [], outputs: [], hash: 'h', callable: true },
    ...overrides,
  } as FlowVersion;
}

function makeAssignment(overrides: Partial<McpServerFlow> = {}): McpServerFlow {
  return {
    mcpServerFlowId: 'assign-1',
    mcpServerId: 'server-1',
    flowId: 'flow-1',
    kind: McpServerFlowKindENUM.INCLUDE,
    toolName: null,
    toolDescription: null,
    enabled: true,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  } as McpServerFlow;
}

function makeClient(overrides: Partial<OAuthClient> = {}): OAuthClient {
  return {
    clientId: 'client-1',
    clientName: 'Zapier-like bot',
    organizationId: ORG,
    mcpServerId: 'server-1',
    kind: OAuthClientKindENUM.CONFIDENTIAL,
    disabledAt: null,
    lastUsedAt: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  } as OAuthClient;
}

// --- generic array-backed repo fake -----------------------------------------

/**
 * True iff `row` satisfies every predicate in `where`. Handles plain equality
 * AND a real `In([...])` `FindOperator` (findDetail/eligibleFlows batch-load
 * by `flowId: In(flowIds)`) — real TypeORM `FindOperator` instances expose
 * the operand array via a `.value` getter, same duck-type check
 * `mcpServerToolset.service.spec.ts`'s `wireVersionRead` uses.
 */
function matchesWhere<T>(row: T, where: Record<string, unknown>): boolean {
  // TypeORM entity classes carry no string index signature, so `row` can't be
  // typed `Record<string, unknown>` at the parameter boundary (TS rejects the
  // assignment for anything but a fresh object literal) — cast once here,
  // internally, rather than constraining every caller's entity type.
  const r = row as unknown as Record<string, unknown>;
  return Object.entries(where).every(([key, value]) => {
    if (value && typeof value === 'object' && 'value' in value) {
      const operand = value.value;
      if (Array.isArray(operand)) return operand.includes(r[key]);
    }
    return r[key] === value;
  });
}

/**
 * Array-backed fake repo for the mostly-read entities (McpServer, Flow,
 * FlowVersion, OAuthClient). `idKey` is passed explicitly (never guessed) —
 * McpServer has BOTH `mcpServerId` and `organizationId` keys ending in "Id",
 * and `Object.keys(entity).find(k => k.endsWith('Id'))` would non-deterministically
 * pick whichever happens to be inserted first, corrupting the save/upsert
 * identity check.
 */
function makeArrayRepo<T>(store: T[], idKey: keyof T) {
  return {
    find: jest.fn(({ where }: { where?: Record<string, unknown> } = {}) => Promise.resolve(where ? store.filter((r) => matchesWhere(r, where)) : [...store])),
    findOne: jest.fn(({ where }: { where: Record<string, unknown> }) => Promise.resolve(store.find((r) => matchesWhere(r, where)) ?? null)),
    count: jest.fn(({ where }: { where?: Record<string, unknown> } = {}) => Promise.resolve(where ? store.filter((r) => matchesWhere(r, where)).length : store.length)),
    create: jest.fn((partial: Partial<T>) => ({ ...partial }) as T),
    save: jest.fn((entity: T) => {
      const withId = entity[idKey] === undefined ? ({ ...entity, [idKey]: `generated-${store.length + 1}` } as T) : entity;
      const existingIdx = store.findIndex((r) => r[idKey] === withId[idKey]);
      if (existingIdx >= 0) store[existingIdx] = withId;
      else store.push(withId);
      return Promise.resolve(withId);
    }),
    delete: jest.fn((where: Record<string, unknown>) => {
      const before = store.length;
      const remaining = store.filter((r) => !matchesWhere(r, where));
      store.length = 0;
      store.push(...remaining);
      return Promise.resolve({ affected: before - store.length });
    }),
  };
}

/**
 * Map-backed fake for McpServerFlow, keyed by the (mcpServerId,flowId) unique
 * index. `upsert` models the real `INSERT … ON CONFLICT (mcpServerId,flowId)
 * DO UPDATE` — on conflict it merges over the existing row (preserving its
 * mcpServerFlowId), otherwise it inserts a fresh one. Mirrors
 * OAuthAuthorizationService.spec's `makeGrantRepo` idiom.
 */
function makeAssignmentRepo(store: Map<string, McpServerFlow>) {
  const key = (mcpServerId: string, flowId: string) => `${mcpServerId}|${flowId}`;
  return {
    find: jest.fn(({ where }: { where: Record<string, unknown> }) => Promise.resolve([...store.values()].filter((r) => matchesWhere(r, where)))),
    findOne: jest.fn(({ where }: { where: Record<string, unknown> }) => Promise.resolve([...store.values()].find((r) => matchesWhere(r, where)) ?? null)),
    upsert: jest.fn((row: Partial<McpServerFlow>, _opts: { conflictPaths: string[] }) => {
      const k = key(row.mcpServerId!, row.flowId!);
      const existing = store.get(k);
      const merged: McpServerFlow = {
        ...(existing ?? ({} as McpServerFlow)),
        ...row,
        mcpServerFlowId: existing?.mcpServerFlowId ?? `assign-${store.size + 1}`,
        createdAt: existing?.createdAt ?? new Date(),
        updatedAt: new Date(),
      };
      store.set(k, merged);
      return Promise.resolve({ identifiers: [{ mcpServerFlowId: merged.mcpServerFlowId }], generatedMaps: [], raw: [] });
    }),
    delete: jest.fn((where: Record<string, unknown>) => {
      let affected = 0;
      for (const [k, row] of [...store.entries()]) {
        if (matchesWhere(row, where)) {
          store.delete(k);
          affected += 1;
        }
      }
      return Promise.resolve({ affected });
    }),
  };
}

// --- suite -------------------------------------------------------------

/**
 * A Postgres unique-violation as TypeORM surfaces it: a `QueryFailedError`
 * carrying the driver's SQLSTATE on `code` (the shape
 * `McpServerManagementService.isUniqueViolation` narrows, mirroring
 * `organization.service.ts`'s `rethrowSlugConflict`).
 */
function uniqueViolation(constraint: string): QueryFailedError {
  return Object.assign(new QueryFailedError('INSERT …', [], new Error('duplicate key value violates unique constraint')), { code: '23505', constraint });
}

describe('McpServerManagementService', () => {
  let serverStore: McpServer[];
  let flowStore: Flow[];
  let versionStore: FlowVersion[];
  let clientStore: OAuthClient[];
  let assignStore: Map<string, McpServerFlow>;
  let toolNameStore: McpServerToolName[];

  // Exposed so the concurrency tests can make a single write throw the
  // unique-violation a racing transaction would have caused.
  let serverRepo: ReturnType<typeof makeArrayRepo<McpServer>>;
  let assignmentRepo: ReturnType<typeof makeAssignmentRepo>;
  let toolNameRepo: ReturnType<typeof makeArrayRepo<McpServerToolName>>;

  let toolset: { resolveToolset: jest.Mock };
  let oauthClientService: { disableClient: jest.Mock; mintConfidentialClient: jest.Mock };
  let events: { emit: jest.Mock };

  let service: McpServerManagementService;

  beforeEach(async () => {
    serverStore = [makeServer()];
    flowStore = [];
    versionStore = [];
    clientStore = [];
    assignStore = new Map();
    toolNameStore = [];

    toolset = { resolveToolset: jest.fn().mockResolvedValue([]) };
    oauthClientService = {
      disableClient: jest.fn().mockResolvedValue(undefined),
      mintConfidentialClient: jest.fn().mockResolvedValue({ clientId: 'client-minted', clientSecret: 'plaintext-secret' }),
    };
    events = { emit: jest.fn().mockReturnValue(true) };

    // save() must mutate the SAME backing array both the 'write' and 'read'
    // token point at — real writer/reader replicas eventually agree, and the
    // service reads its own writes back out (e.g. update() re-fetches via the
    // write repo, list()/findDetail() via the read repo).
    serverRepo = makeArrayRepo(serverStore, 'mcpServerId');
    assignmentRepo = makeAssignmentRepo(assignStore);
    const flowRepo = makeArrayRepo(flowStore, 'flowId');
    const versionRepo = makeArrayRepo(versionStore, 'flowVersionId');
    const clientRepo = makeArrayRepo(clientStore, 'clientId');
    toolNameRepo = makeArrayRepo(toolNameStore, 'mcpServerToolNameId');

    const moduleRef = await Test.createTestingModule({
      providers: [
        McpServerManagementService,
        { provide: getRepositoryToken(McpServer), useValue: serverRepo },
        { provide: getRepositoryToken(McpServer, 'read'), useValue: serverRepo },
        { provide: getRepositoryToken(McpServerFlow), useValue: assignmentRepo },
        { provide: getRepositoryToken(McpServerFlow, 'read'), useValue: assignmentRepo },
        { provide: getRepositoryToken(McpServerToolName), useValue: toolNameRepo },
        { provide: getRepositoryToken(McpServerToolName, 'read'), useValue: toolNameRepo },
        { provide: getRepositoryToken(Flow, 'read'), useValue: flowRepo },
        { provide: getRepositoryToken(FlowVersion, 'read'), useValue: versionRepo },
        { provide: getRepositoryToken(OAuthClient, 'read'), useValue: clientRepo },
        { provide: McpServerToolsetService, useValue: toolset },
        { provide: OAuthClientService, useValue: oauthClientService },
        { provide: KFEventEmitterV2, useValue: events },
      ],
    }).compile();

    service = moduleRef.get(McpServerManagementService);
  });

  // ---- suggestSlug (pure helper) -----------------------------------------

  describe('suggestSlug', () => {
    it('slugifies a display name to a dash-cased, letter-first slug', () => {
      expect(suggestSlug('HR Tools', new Set())).toBe('hr-tools');
    });

    it('suffixes -2, -3, … on collision with an existing org slug', () => {
      expect(suggestSlug('HR Tools', new Set(['hr-tools']))).toBe('hr-tools-2');
      expect(suggestSlug('HR Tools', new Set(['hr-tools', 'hr-tools-2']))).toBe('hr-tools-3');
    });

    it('steers away from a reserved word', () => {
      expect(suggestSlug('Admin', new Set())).toBe('admin-server');
    });

    it('prefixes a digit-first name so the slug stays letter-first', () => {
      expect(suggestSlug('123 Flows', new Set())).toMatch(/^[a-z]/);
    });

    // Regression coverage for the Critical DoS found in review wave 1: a
    // slugified base at (or one under) MCP_SERVER_SLUG_REGEX's 64-char max,
    // combined with a pre-existing collision, used to make the OLD
    // implementation's `clampSlug(`${base}-${n}`)` truncate the numeric
    // suffix clean off — `candidate === base` on every iteration, so
    // `while (existingSlugs.has(candidate))` never terminated (a full
    // svc-event-loop hang, since Node is single-threaded). These tests call
    // the exported pure `suggestSlug` directly with a real collision at the
    // exact boundary length and assert it RETURNS a genuinely distinct,
    // suffix-preserving, regex-valid slug — the assertions (not just the
    // fact that the test completes) are what would have caught the bug: the
    // old code would have returned `base` unchanged forever (an infinite
    // loop never reaches an assertion at all, so these tests would have
    // hung the whole `jest` process rather than fail cleanly).
    it('regression (Critical DoS, review wave 1): a 64-char base colliding with itself returns a distinct, suffix-preserving slug', () => {
      const base = 'a'.repeat(64); // MCP_SERVER_SLUG_REGEX's exact max — slugifies 1:1, no transliteration needed
      expect(base).toHaveLength(64);

      const result = suggestSlug(base, new Set([base]));

      expect(result).not.toBe(base);
      expect(result).toMatch(/-2$/);
      expect(result).toMatch(MCP_SERVER_SLUG_REGEX);
      expect(result.length).toBeLessThanOrEqual(64);
    });

    it('regression (Critical DoS, review wave 1): a 63-char base colliding with itself returns a distinct, suffix-preserving slug', () => {
      const base = 'a'.repeat(63); // one under the max — reproduced the same hang per the reviewer's report
      expect(base).toHaveLength(63);

      const result = suggestSlug(base, new Set([base]));

      expect(result).not.toBe(base);
      expect(result).toMatch(/-2$/);
      expect(result).toMatch(MCP_SERVER_SLUG_REGEX);
      expect(result.length).toBeLessThanOrEqual(64);
    });

    it('regression: keeps producing distinct, regex-valid suffixes across repeated boundary-length collisions (no repeats, no hang)', () => {
      const base = 'a'.repeat(64);
      const seen = new Set<string>([base]);
      for (let i = 0; i < 10; i++) {
        const next = suggestSlug(base, seen);
        expect(seen.has(next)).toBe(false);
        expect(next).toMatch(MCP_SERVER_SLUG_REGEX);
        seen.add(next);
      }
    });

    it('regression: exhausting MAX_SUGGESTION_ATTEMPTS throws a clean 409 (SLUG_SUGGESTION_EXHAUSTED) instead of looping forever', () => {
      const base = 'a'.repeat(64);
      const existing = new Set<string>([base]);
      // Black-box exhaustion: repeatedly ask for a suggestion and block whatever
      // comes back. Since suggestSlug always searches from n=2, this walks the
      // full n=2..1000 range over exactly 999 calls without needing to know the
      // internal truncation math.
      for (let i = 0; i < 999; i++) {
        const next = suggestSlug(base, existing);
        existing.add(next);
      }

      let caught: unknown;
      try {
        suggestSlug(base, existing);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ConflictException);
      expect((caught as ConflictException).getResponse()).toMatchObject({ code: 'SLUG_SUGGESTION_EXHAUSTED' });
    });
  });

  // ---- create -------------------------------------------------------------

  describe('create', () => {
    it('suggests a slug from name when omitted', async () => {
      const result = await service.create(ORG, { name: 'Sales Bots' }, USER);
      expect(result.slug).toBe('sales-bots');
      expect(result.canonicalUrl).toContain('/mcp/sales-bots');
    });

    it('collision-suffixes the suggested slug against existing org slugs', async () => {
      serverStore.push(makeServer({ mcpServerId: 'server-2', slug: 'sales-bots' }));
      const result = await service.create(ORG, { name: 'Sales Bots' }, USER);
      expect(result.slug).toBe('sales-bots-2');
    });

    it('rejects an explicitly-supplied reserved slug', async () => {
      await expect(service.create(ORG, { name: 'x', slug: 'admin' }, USER)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects an explicitly-supplied slug already used in this org', async () => {
      await expect(service.create(ORG, { name: 'Dup', slug: 'hr-tools' }, USER)).rejects.toBeInstanceOf(ConflictException);
    });

    it('does not reject the same slug when it belongs to a DIFFERENT org', async () => {
      const result = await service.create(OTHER_ORG, { name: 'Dup', slug: 'hr-tools' }, USER);
      expect(result.slug).toBe('hr-tools');
    });

    it('rejects a blank name', async () => {
      await expect(service.create(ORG, { name: '   ' }, USER)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('emits mcp_server.created with organizationId/mcpServerId/actorUserId', async () => {
      const result = await service.create(ORG, { name: 'Sales Bots' }, USER);
      expect(events.emit).toHaveBeenCalledWith(MCP_SERVER_EVENTS.CREATED, expect.objectContaining({ organizationId: ORG, mcpServerId: result.mcpServerId, actorUserId: USER }));
    });

    it('uses the accurate resolveToolset count (not the list-view approximation) for the create response', async () => {
      toolset.resolveToolset.mockResolvedValueOnce([{ toolName: 't1' }, { toolName: 't2' }]);
      const result = await service.create(ORG, { name: 'Sales Bots' }, USER);
      expect(result.toolCount).toBe(2);
    });

    // ---- check-then-insert race (MCP-MINORS f) -------------------------------

    it('409s (not 500s) when a concurrent create wins the (organizationId, slug) unique index between the pre-check and the INSERT', async () => {
      // Both requests read an empty slug set, so the pre-check passes for both;
      // the loser's INSERT is the one the DB rejects with 23505.
      serverRepo.save.mockRejectedValueOnce(uniqueViolation('uq_mcp_servers_org_slug'));

      const call = service.create(ORG, { name: 'Sales Bots', slug: 'sales-bots' }, USER);

      await expect(call).rejects.toBeInstanceOf(ConflictException);
      // Same error body the pre-check returns, so a client sees one shape either way.
      await expect(call).rejects.toMatchObject({ response: expect.objectContaining({ code: 'MCP_SERVER_SLUG_CONFLICT' }) as Record<string, unknown> });
    });

    it('does not emit mcp_server.created when the INSERT loses the slug race', async () => {
      serverRepo.save.mockRejectedValueOnce(uniqueViolation('uq_mcp_servers_org_slug'));
      await expect(service.create(ORG, { name: 'Sales Bots' }, USER)).rejects.toBeInstanceOf(ConflictException);
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('rethrows a non-unique-violation DB error untouched (never masks an unrelated failure as a 409)', async () => {
      serverRepo.save.mockRejectedValueOnce(new Error('connection terminated'));
      await expect(service.create(ORG, { name: 'Sales Bots' }, USER)).rejects.toThrow('connection terminated');
    });
  });

  // ---- update ---------------------------------------------------------------

  describe('update', () => {
    it('rejects a slug change without confirmBreakingSlugChange: true', async () => {
      await expect(service.update(ORG, 'server-1', { slug: 'new-slug' }, USER)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('accepts a slug change with confirmBreakingSlugChange: true and emits mcp_server.updated', async () => {
      const result = await service.update(ORG, 'server-1', { slug: 'new-slug', confirmBreakingSlugChange: true }, USER);
      expect(result.slug).toBe('new-slug');
      expect(events.emit).toHaveBeenCalledWith(MCP_SERVER_EVENTS.UPDATED, expect.objectContaining({ organizationId: ORG, mcpServerId: 'server-1', actorUserId: USER }));
    });

    it('rejects a confirmed slug change that collides with ANOTHER server in the org', async () => {
      serverStore.push(makeServer({ mcpServerId: 'server-2', slug: 'taken' }));
      await expect(service.update(ORG, 'server-1', { slug: 'taken', confirmBreakingSlugChange: true }, USER)).rejects.toBeInstanceOf(ConflictException);
    });

    it('is a no-op conflict check against ITS OWN current slug (re-submitting the same slug with confirm is fine)', async () => {
      const result = await service.update(ORG, 'server-1', { slug: 'hr-tools', confirmBreakingSlugChange: true }, USER);
      expect(result.slug).toBe('hr-tools');
    });

    it('updates name/description/mode/syncTimeoutMs/isEnabled', async () => {
      const result = await service.update(ORG, 'server-1', { name: 'Renamed', description: 'd', mode: McpServerModeENUM.ALL_EXCEPT, syncTimeoutMs: 5000, isEnabled: false }, USER);
      expect(result).toMatchObject({ name: 'Renamed', description: 'd', mode: McpServerModeENUM.ALL_EXCEPT, syncTimeoutMs: 5000, isEnabled: false });
    });

    it('rejects a blank name', async () => {
      await expect(service.update(ORG, 'server-1', { name: '  ' }, USER)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('404s org-scoped — a server that exists in a different org is not found', async () => {
      await expect(service.update(OTHER_ORG, 'server-1', { name: 'x' }, USER)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // ---- delete -------------------------------------------------------------

  describe('delete', () => {
    it('disables every bound OAuthClient before removing the server, and emits mcp_server.deleted', async () => {
      clientStore.push(makeClient({ clientId: 'client-a' }), makeClient({ clientId: 'client-b' }));

      await service.delete(ORG, 'server-1', USER);

      expect(oauthClientService.disableClient).toHaveBeenCalledWith('client-a');
      expect(oauthClientService.disableClient).toHaveBeenCalledWith('client-b');
      expect(serverStore.find((s) => s.mcpServerId === 'server-1')).toBeUndefined();
      expect(events.emit).toHaveBeenCalledWith(MCP_SERVER_EVENTS.DELETED, expect.objectContaining({ organizationId: ORG, mcpServerId: 'server-1', actorUserId: USER, disabledClientCount: 2 }));
    });

    it('does not disable clients bound to a DIFFERENT server', async () => {
      clientStore.push(makeClient({ clientId: 'client-other', mcpServerId: 'server-other' }));
      await service.delete(ORG, 'server-1', USER);
      expect(oauthClientService.disableClient).not.toHaveBeenCalled();
    });

    it('best-effort: a disableClient failure does not block the delete', async () => {
      clientStore.push(makeClient({ clientId: 'client-a' }));
      oauthClientService.disableClient.mockRejectedValueOnce(new Error('boom'));

      await expect(service.delete(ORG, 'server-1', USER)).resolves.toBeUndefined();
      expect(serverStore.find((s) => s.mcpServerId === 'server-1')).toBeUndefined();
      expect(events.emit).toHaveBeenCalledWith(MCP_SERVER_EVENTS.DELETED, expect.anything());
    });

    it('404s org-scoped — no delete, no disable, no event for a foreign-org id', async () => {
      await expect(service.delete(OTHER_ORG, 'server-1', USER)).rejects.toBeInstanceOf(NotFoundException);
      expect(oauthClientService.disableClient).not.toHaveBeenCalled();
      expect(serverStore.find((s) => s.mcpServerId === 'server-1')).toBeDefined();
      expect(events.emit).not.toHaveBeenCalled();
    });
  });

  // ---- assignFlow -----------------------------------------------------------

  describe('assignFlow', () => {
    it('rejects a flow that does not belong to this organization', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', organizationId: OTHER_ORG }));
      await expect(service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE }, USER)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('INCLUDE on a flow with no published version -> 422 NOT_PUBLISHED', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: null }));
      const call = service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE }, USER);
      await expect(call).rejects.toBeInstanceOf(UnprocessableEntityException);
      await expect(call).rejects.toMatchObject({ response: expect.objectContaining({ code: 'NOT_PUBLISHED' }) as Record<string, unknown> });
    });

    it('INCLUDE on a flow whose interface no longer derives -> 422 SCHEMA_UNDERIVABLE', async () => {
      // Previously a 200: assertCallable stopped at published+callable, so the
      // assignment was accepted and the tool then never appeared (FLOWIO-TYPES-FU b).
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(
        makeVersion({
          flowVersionId: 'version-1',
          flowInterface: { inputs: [{ name: 'bogus', type: 'banana' as unknown as FlowIoTypeENUM, required: true }], outputs: [], hash: 'h', callable: true },
        }),
      );
      const call = service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE }, USER);
      await expect(call).rejects.toMatchObject({ response: expect.objectContaining({ code: 'SCHEMA_UNDERIVABLE' }) as Record<string, unknown> });
    });

    it('an override that another flow has RESERVED -> 409', async () => {
      // resolveToolset only sees flows currently in the toolset; a reservation held
      // by a temporarily-broken flow must block the name too, or that flow loses it
      // the moment it recovers (FLOWIO-TYPES-FU c).
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));
      toolNameStore.push({ mcpServerToolNameId: 'r-1', mcpServerId: 'server-1', flowId: 'flow-other', toolName: 'taken_name' } as McpServerToolName);

      const call = service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE, toolName: 'taken_name' }, USER);
      await expect(call).rejects.toMatchObject({ response: expect.objectContaining({ code: 'MCP_TOOL_NAME_CONFLICT' }) as Record<string, unknown> });
    });

    it("setting an explicit override drops that pairing's auto-assigned reservation", async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));
      toolNameStore.push({ mcpServerToolNameId: 'r-1', mcpServerId: 'server-1', flowId: 'flow-1', toolName: 'auto_name' } as McpServerToolName);

      await service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE, toolName: 'chosen_name' }, USER);

      expect(toolNameRepo.delete).toHaveBeenCalledWith({ mcpServerId: 'server-1', flowId: 'flow-1' });
    });

    it('INCLUDE on a published-but-non-callable flow -> 422 NOT_CALLABLE', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1', flowInterface: { inputs: [], outputs: [], hash: 'h', callable: false } }));
      const call = service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE }, USER);
      await expect(call).rejects.toBeInstanceOf(UnprocessableEntityException);
      await expect(call).rejects.toMatchObject({ response: expect.objectContaining({ code: 'NOT_CALLABLE' }) as Record<string, unknown> });
    });

    it('INCLUDE on a published + callable flow succeeds and emits mcp_server.flow.assigned', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));

      const result = await service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE, toolName: 'get_worker' }, USER);

      expect(result).toEqual({ kind: McpServerFlowKindENUM.INCLUDE, toolName: 'get_worker', toolDescription: null, enabled: true });
      expect(events.emit).toHaveBeenCalledWith(MCP_SERVER_EVENTS.FLOW_ASSIGNED, expect.objectContaining({ organizationId: ORG, mcpServerId: 'server-1', flowId: 'flow-1', actorUserId: USER, kind: McpServerFlowKindENUM.INCLUDE }));
    });

    it('EXCLUDE never requires eligibility — succeeds even on an unpublished flow', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: null }));
      const result = await service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.EXCLUDE }, USER);
      expect(result.kind).toBe(McpServerFlowKindENUM.EXCLUDE);
    });

    it('rejects a toolName already used by a DIFFERENT flow on the same server', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }), makeFlow({ flowId: 'flow-2', publishedVersionId: 'version-2' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }), makeVersion({ flowVersionId: 'version-2', flowId: 'flow-2' }));
      assignStore.set('server-1|flow-1', makeAssignment({ flowId: 'flow-1', toolName: 'get_worker' }));

      await expect(service.assignFlow(ORG, 'server-1', 'flow-2', { kind: McpServerFlowKindENUM.INCLUDE, toolName: 'get_worker' }, USER)).rejects.toBeInstanceOf(ConflictException);
    });

    // ---- reserved companion tool names (finding #5) ------------------------

    it('rejects an override toolName that collides with a reserved companion tool name', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));

      const call = service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE, toolName: MCP_GET_RUN_RESULT_TOOL }, USER);

      await expect(call).rejects.toBeInstanceOf(ConflictException);
      await expect(call).rejects.toMatchObject({ response: expect.objectContaining({ code: 'MCP_TOOL_NAME_RESERVED' }) as Record<string, unknown> });
      expect(assignStore.size).toBe(0);
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('rejects a reserved override even when it would otherwise be a no-op re-submission for the same flow', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));
      assignStore.set('server-1|flow-1', makeAssignment({ flowId: 'flow-1', toolName: MCP_LIST_RUNS_TOOL }));

      const call = service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE, toolName: MCP_LIST_RUNS_TOOL }, USER);

      await expect(call).rejects.toBeInstanceOf(ConflictException);
      await expect(call).rejects.toMatchObject({ response: expect.objectContaining({ code: 'MCP_TOOL_NAME_RESERVED' }) as Record<string, unknown> });
    });

    // ---- derived-slug conflicts (finding #4) --------------------------------

    it("409s an override toolName that collides with another flow's current DERIVED (non-overridden) name — no persisted row exists for that name, so the naive persisted-row check alone would miss it", async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));
      // flow-2 has NO McpServerFlow row at all — it's exposed purely via its
      // derived slug (e.g. ALL_EXCEPT mode). resolveToolset is the only source
      // of truth for that effective name.
      toolset.resolveToolset.mockResolvedValue([{ toolName: 'get_worker', description: 'Get Worker', flowId: 'flow-2', publishedVersionId: 'version-2', inputSchema: {} }]);

      const call = service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE, toolName: 'get_worker' }, USER);

      await expect(call).rejects.toBeInstanceOf(ConflictException);
      await expect(call).rejects.toMatchObject({ response: expect.objectContaining({ code: 'MCP_TOOL_NAME_CONFLICT' }) as Record<string, unknown> });
      expect(assignStore.size).toBe(0);
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('does not conflict with its OWN current derived/effective name — resubmitting the name resolveToolset already attributes to this flowId succeeds', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));
      toolset.resolveToolset.mockResolvedValue([{ toolName: 'get_worker', description: 'Get Worker', flowId: 'flow-1', publishedVersionId: 'version-1', inputSchema: {} }]);

      const result = await service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE, toolName: 'get_worker' }, USER);

      expect(result.toolName).toBe('get_worker');
    });

    it('does not call resolveToolset (no extra query cost) when no toolName override is supplied', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));

      await service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE }, USER);

      expect(toolset.resolveToolset).not.toHaveBeenCalled();
    });

    it('a legitimate, non-colliding override still resolves normally alongside other flows exposed under their derived names', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));
      toolset.resolveToolset.mockResolvedValue([{ toolName: 'some_other_flow', description: 'x', flowId: 'flow-2', publishedVersionId: 'version-2', inputSchema: {} }]);

      const result = await service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE, toolName: 'my_custom_name' }, USER);

      expect(result.toolName).toBe('my_custom_name');
      expect(events.emit).toHaveBeenCalledWith(MCP_SERVER_EVENTS.FLOW_ASSIGNED, expect.objectContaining({ toolName: 'my_custom_name' }));
    });

    it('allows re-submitting the same toolName for the SAME flow (upsert, not a conflict)', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));
      assignStore.set('server-1|flow-1', makeAssignment({ flowId: 'flow-1', toolName: 'get_worker' }));

      const result = await service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE, toolName: 'get_worker', enabled: false }, USER);
      expect(result).toEqual({ kind: McpServerFlowKindENUM.INCLUDE, toolName: 'get_worker', toolDescription: null, enabled: false });
    });

    it('404s org-scoped — no such server in this org', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1' }));
      await expect(service.assignFlow(OTHER_ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE }, USER)).rejects.toBeInstanceOf(NotFoundException);
    });

    // ---- check-then-insert race (MCP-MINORS f) -------------------------------

    it('409s (not 500s) when a concurrent assign claims the same toolName — the upsert conflicts on (mcpServerId, flowId), so the partial-unique (mcpServerId, toolName) index escapes it', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));
      // Both requests pass the persisted-row + derived-name pre-checks; the
      // loser's INSERT trips uq_msf_server_toolname.
      assignmentRepo.upsert.mockRejectedValueOnce(uniqueViolation('uq_msf_server_toolname'));

      const call = service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE, toolName: 'get_worker' }, USER);

      await expect(call).rejects.toBeInstanceOf(ConflictException);
      await expect(call).rejects.toMatchObject({ response: expect.objectContaining({ code: 'MCP_TOOL_NAME_CONFLICT' }) as Record<string, unknown> });
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('rethrows a unique violation on an assign with NO toolName — the partial index cannot fire there, so translating it to a name conflict would be a lie', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));
      assignmentRepo.upsert.mockRejectedValueOnce(uniqueViolation('some_other_index'));

      await expect(service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE }, USER)).rejects.toBeInstanceOf(QueryFailedError);
    });

    it('rethrows a non-unique-violation DB error untouched', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));
      assignmentRepo.upsert.mockRejectedValueOnce(new Error('connection terminated'));

      await expect(service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE, toolName: 'get_worker' }, USER)).rejects.toThrow('connection terminated');
    });
  });

  // ---- removeFlow -----------------------------------------------------------

  describe('removeFlow', () => {
    it('removes the assignment and emits mcp_server.flow.removed', async () => {
      assignStore.set('server-1|flow-1', makeAssignment({ flowId: 'flow-1' }));
      await service.removeFlow(ORG, 'server-1', 'flow-1', USER);
      expect(assignStore.has('server-1|flow-1')).toBe(false);
      expect(events.emit).toHaveBeenCalledWith(MCP_SERVER_EVENTS.FLOW_REMOVED, expect.objectContaining({ organizationId: ORG, mcpServerId: 'server-1', flowId: 'flow-1', actorUserId: USER }));
    });

    it('404s when no assignment exists for that flow', async () => {
      await expect(service.removeFlow(ORG, 'server-1', 'flow-missing', USER)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // ---- eligibleFlows ----------------------------------------------------

  describe('eligibleFlows', () => {
    it('annotates NOT_PUBLISHED for a flow with no published version', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: null }));
      const [row] = await service.eligibleFlows(ORG, 'server-1');
      expect(row).toMatchObject({ flowId: 'flow-1', eligible: false, reason: 'NOT_PUBLISHED' });
    });

    it('annotates NOT_CALLABLE for a published, non-callable flow', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1', flowInterface: { inputs: [], outputs: [], hash: 'h', callable: false } }));
      const [row] = await service.eligibleFlows(ORG, 'server-1');
      expect(row).toMatchObject({ flowId: 'flow-1', eligible: false, reason: 'NOT_CALLABLE' });
    });

    it('marks a published + callable flow eligible with NO reason key', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));
      const [row] = await service.eligibleFlows(ORG, 'server-1');
      expect(row.eligible).toBe(true);
      expect(row).not.toHaveProperty('reason');
    });

    it('never emits a PRIVATE-flavored reason — only the shared vocabulary', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: null }), makeFlow({ flowId: 'flow-2', publishedVersionId: 'version-2' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-2', flowId: 'flow-2', flowInterface: { inputs: [], outputs: [], hash: 'h', callable: false } }));
      const rows = await service.eligibleFlows(ORG, 'server-1');
      for (const row of rows) {
        if (row.reason !== undefined) expect(MCP_FLOW_INELIGIBILITY_REASONS).toContain(row.reason);
      }
    });

    // FLOWIO-TYPES-FU (b): eligibility and toolset inclusion answer the same
    // question now. Before, a flow whose stamped interface no longer derived read
    // back eligible here and then quietly failed to appear in tools/list.
    it('annotates SCHEMA_UNDERIVABLE (with detail) for a callable flow whose interface no longer derives', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(
        makeVersion({
          flowVersionId: 'version-1',
          // 'banana' is not a known flow I/O type or alias -> normalizeFlowIoType throws.
          flowInterface: { inputs: [{ name: 'bogus', type: 'banana' as unknown as FlowIoTypeENUM, required: true }], outputs: [], hash: 'h', callable: true },
        }),
      );
      const [row] = await service.eligibleFlows(ORG, 'server-1');
      expect(row).toMatchObject({ flowId: 'flow-1', eligible: false, reason: 'SCHEMA_UNDERIVABLE' });
      expect(row.reasonDetail).toContain('bogus');
    });

    it('includes the current assignment for a flow already attached to this server', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));
      assignStore.set('server-1|flow-1', makeAssignment({ flowId: 'flow-1', toolName: 'get_worker', enabled: false }));

      const [row] = await service.eligibleFlows(ORG, 'server-1');
      expect(row.assignment).toEqual({ kind: McpServerFlowKindENUM.INCLUDE, toolName: 'get_worker', toolDescription: null, enabled: false });
    });

    it('404s org-scoped', async () => {
      await expect(service.eligibleFlows(OTHER_ORG, 'server-1')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // ---- list / findDetail --------------------------------------------------

  describe('list', () => {
    it('only returns servers for the requested organization', async () => {
      serverStore.push(makeServer({ mcpServerId: 'server-2', organizationId: OTHER_ORG, slug: 'other' }));
      const result = await service.list(ORG);
      expect(result.map((r) => r.mcpServerId)).toEqual(['server-1']);
    });

    it('estimates SELECTED-mode tool count from enabled INCLUDE assignments', async () => {
      assignStore.set('server-1|flow-1', makeAssignment({ flowId: 'flow-1', kind: McpServerFlowKindENUM.INCLUDE, enabled: true }));
      assignStore.set('server-1|flow-2', makeAssignment({ flowId: 'flow-2', kind: McpServerFlowKindENUM.INCLUDE, enabled: false }));
      const [row] = await service.list(ORG);
      expect(row.toolCount).toBe(1);
    });

    it('estimates ALL_EXCEPT-mode tool count from total org flows minus EXCLUDE assignments', async () => {
      serverStore[0] = makeServer({ mode: McpServerModeENUM.ALL_EXCEPT });
      flowStore.push(makeFlow({ flowId: 'flow-1' }), makeFlow({ flowId: 'flow-2' }), makeFlow({ flowId: 'flow-3' }));
      assignStore.set('server-1|flow-1', makeAssignment({ flowId: 'flow-1', kind: McpServerFlowKindENUM.EXCLUDE }));
      const [row] = await service.list(ORG);
      expect(row.toolCount).toBe(2);
    });
  });

  describe('findDetail', () => {
    it('uses resolveToolset (not the list-view approximation) and projects flowName + inputFields', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', name: 'Get Worker' }));
      toolset.resolveToolset.mockResolvedValueOnce([
        {
          toolName: 'get_worker',
          description: 'Fetch a worker record',
          flowId: 'flow-1',
          publishedVersionId: 'version-1',
          inputSchema: { type: 'object', properties: { associateOid: { type: 'string' } }, required: ['associateOid'] },
        },
      ]);

      const detail = await service.findDetail(ORG, 'server-1');

      expect(detail.toolCount).toBe(1);
      expect(detail.tools).toEqual([{ toolName: 'get_worker', description: 'Fetch a worker record', flowId: 'flow-1', flowName: 'Get Worker', inputFields: ['associateOid'] }]);
    });

    it('404s org-scoped', async () => {
      await expect(service.findDetail(OTHER_ORG, 'server-1')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // ---- mintClient / listClients / revokeClient (program D task 10) --------

  describe('mintClient', () => {
    it('verifies the server belongs to the org, delegates to OAuthClientService.mintConfidentialClient, and returns the one-time secret', async () => {
      const result = await service.mintClient(ORG, 'server-1', { clientName: 'Zapier-like bot' }, USER);

      expect(oauthClientService.mintConfidentialClient).toHaveBeenCalledWith({
        organizationId: ORG,
        mcpServerId: 'server-1',
        clientName: 'Zapier-like bot',
        createdBy: USER,
      });
      expect(result).toEqual({ clientId: 'client-minted', clientSecret: 'plaintext-secret', clientName: 'Zapier-like bot' });
    });

    it('emits mcp_server.client.created with organizationId/mcpServerId/actorUserId/clientId', async () => {
      const result = await service.mintClient(ORG, 'server-1', { clientName: 'Zapier-like bot' }, USER);

      expect(events.emit).toHaveBeenCalledWith(MCP_SERVER_EVENTS.CLIENT_CREATED, expect.objectContaining({ organizationId: ORG, mcpServerId: 'server-1', actorUserId: USER, clientId: result.clientId, clientName: 'Zapier-like bot' }));
    });

    it('404s org-scoped — does not mint a client for a server in a different org', async () => {
      await expect(service.mintClient(OTHER_ORG, 'server-1', { clientName: 'x' }, USER)).rejects.toBeInstanceOf(NotFoundException);
      expect(oauthClientService.mintConfidentialClient).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });
  });

  describe('listClients', () => {
    it('returns metadata only, scoped to this org + server, and NEVER includes secret material', async () => {
      clientStore.push(makeClient({ clientId: 'client-a', clientName: 'Bot A' }));

      const [row] = await service.listClients(ORG, 'server-1');

      expect(row).toEqual({ clientId: 'client-a', clientName: 'Bot A', disabledAt: null, lastUsedAt: null, createdAt: row.createdAt });
      expect(row).not.toHaveProperty('clientSecret');
      expect(row).not.toHaveProperty('clientSecretHash');
    });

    it('excludes a client bound to a DIFFERENT server', async () => {
      clientStore.push(makeClient({ clientId: 'client-other', mcpServerId: 'server-other' }));
      const result = await service.listClients(ORG, 'server-1');
      expect(result).toEqual([]);
    });

    it('excludes a client bound to the SAME server id but a DIFFERENT org', async () => {
      clientStore.push(makeClient({ clientId: 'client-foreign-org', organizationId: OTHER_ORG }));
      const result = await service.listClients(ORG, 'server-1');
      expect(result).toEqual([]);
    });

    it('404s org-scoped — no such server in this org', async () => {
      await expect(service.listClients(OTHER_ORG, 'server-1')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('revokeClient', () => {
    it('disables the client and emits mcp_server.client.revoked', async () => {
      clientStore.push(makeClient({ clientId: 'client-a' }));

      await service.revokeClient(ORG, 'server-1', 'client-a', USER);

      expect(oauthClientService.disableClient).toHaveBeenCalledWith('client-a');
      expect(events.emit).toHaveBeenCalledWith(MCP_SERVER_EVENTS.CLIENT_REVOKED, expect.objectContaining({ organizationId: ORG, mcpServerId: 'server-1', actorUserId: USER, clientId: 'client-a' }));
    });

    it('a client bound to a DIFFERENT server on the SAME org 404s WITHOUT calling disableClient', async () => {
      clientStore.push(makeClient({ clientId: 'client-foreign-server', mcpServerId: 'server-other' }));

      await expect(service.revokeClient(ORG, 'server-1', 'client-foreign-server', USER)).rejects.toBeInstanceOf(NotFoundException);
      expect(oauthClientService.disableClient).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('a client bound to the SAME server but a DIFFERENT org 404s WITHOUT calling disableClient (no cross-org revoke)', async () => {
      clientStore.push(makeClient({ clientId: 'client-foreign-org', organizationId: OTHER_ORG }));

      await expect(service.revokeClient(ORG, 'server-1', 'client-foreign-org', USER)).rejects.toBeInstanceOf(NotFoundException);
      expect(oauthClientService.disableClient).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('an unknown clientId 404s WITHOUT calling disableClient', async () => {
      await expect(service.revokeClient(ORG, 'server-1', 'client-does-not-exist', USER)).rejects.toBeInstanceOf(NotFoundException);
      expect(oauthClientService.disableClient).not.toHaveBeenCalled();
    });

    it('404s org-scoped on the SERVER lookup — no such server in this org, no disable, no event', async () => {
      clientStore.push(makeClient({ clientId: 'client-a' }));
      await expect(service.revokeClient(OTHER_ORG, 'server-1', 'client-a', USER)).rejects.toBeInstanceOf(NotFoundException);
      expect(oauthClientService.disableClient).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });
  });
});
