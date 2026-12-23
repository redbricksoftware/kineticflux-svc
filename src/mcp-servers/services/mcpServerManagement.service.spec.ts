// svc/src/mcp-servers/services/mcpServerManagement.service.spec.ts
import { Test } from '@nestjs/testing';
import { BadRequestException, ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { QueryFailedError, Repository } from 'typeorm';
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
    isActive: true,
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
    // `INSERT … ON CONFLICT (conflictPaths) DO UPDATE` — assignFlow claims the
    // override's name in mcp_server_tool_names through this path, re-pointing
    // whatever that pairing held before.
    upsert: jest.fn((row: Partial<T>, opts: { conflictPaths: string[] }) => {
      const incoming = row as Record<string, unknown>;
      const idx = store.findIndex((r) => opts.conflictPaths.every((p) => (r as Record<string, unknown>)[p] === incoming[p]));
      if (idx >= 0) store[idx] = { ...store[idx], ...row };
      else store.push({ ...row, [idKey]: `generated-${store.length + 1}` } as T);
      return Promise.resolve({ identifiers: [], generatedMaps: [], raw: [] });
    }),
    delete: jest.fn((where: Record<string, unknown>) => {
      const before = store.length;
      const remaining = store.filter((r) => !matchesWhere(r, where));
      store.length = 0;
      store.push(...remaining);
      return Promise.resolve({ affected: before - store.length });
    }),
    // `McpServerToolsetService.persistReservations` freezes auto-assigned names
    // through an `insert().into().values().orIgnore().execute()` chain. The F1
    // end-to-end squat test drives a REAL toolset over this fake, so give it a
    // working builder (ON CONFLICT DO NOTHING is approximated as an append —
    // that test reads the RETURNED names, never the persisted rows).
    createQueryBuilder: jest.fn(() => ({
      insert: () => ({
        into: () => ({
          values: (rows: Partial<T>[]) => ({
            orIgnore: () => ({
              execute: () => {
                for (const row of rows) store.push({ ...row, [idKey]: `generated-${store.length + 1}` } as T);
                return Promise.resolve({ raw: [] });
              },
            }),
          }),
        }),
      }),
    })),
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
    /**
     * `assignFlow`/`removeFlow` write `mcp_server_flows` and
     * `mcp_server_tool_names` through ONE EntityManager transaction (both
     * repos are on the default writer connection). Wired in `beforeEach` to
     * hand the callback an EntityManager whose `getRepository` returns these
     * same fakes — the mocked transaction proves the CALL SHAPE only;
     * `mcpServerManagement.toolNameClaim.int-spec.ts` proves the constraint
     * arbitration and the rollback against a real Postgres.
     */
    manager: { transaction: jest.fn() },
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
  let flowRepo: ReturnType<typeof makeArrayRepo<Flow>>;
  // Exposed so the F1 end-to-end squat test can construct a REAL
  // McpServerToolsetService over the same backing stores (the injected toolset
  // is a mock everywhere else).
  let versionRepo: ReturnType<typeof makeArrayRepo<FlowVersion>>;
  // Two SEPARATE fakes over ONE backing array: replicas eventually agree, so
  // the shared store is the honest default — but `delete()` must be provably
  // driven by the WRITER (mcpserverman-1-5), and that is only observable when
  // the two repos are distinct mocks whose calls can be told apart (and whose
  // read side can be made to lag for one call).
  let clientReadRepo: ReturnType<typeof makeArrayRepo<OAuthClient>>;
  let clientWriteRepo: ReturnType<typeof makeArrayRepo<OAuthClient>>;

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
    flowRepo = makeArrayRepo(flowStore, 'flowId');
    versionRepo = makeArrayRepo(versionStore, 'flowVersionId');
    clientReadRepo = makeArrayRepo(clientStore, 'clientId');
    clientWriteRepo = makeArrayRepo(clientStore, 'clientId');
    toolNameRepo = makeArrayRepo(toolNameStore, 'mcpServerToolNameId');

    const txManager = { getRepository: jest.fn((entity: unknown) => (entity === McpServerFlow ? assignmentRepo : toolNameRepo)) };
    assignmentRepo.manager.transaction.mockImplementation((run: (em: typeof txManager) => Promise<unknown>) => run(txManager));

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
        { provide: getRepositoryToken(OAuthClient), useValue: clientWriteRepo },
        { provide: getRepositoryToken(OAuthClient, 'read'), useValue: clientReadRepo },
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

    // ---- direct-caller slug shape parity (mcpserverman-1-3) ----------------
    // The service re-checks RESERVED_SLUGS so a direct caller gets the same
    // guarantee as the DTO pipe; MCP_SERVER_SLUG_REGEX now gets the same
    // treatment, because a slug that violates it is not round-trippable
    // through parseCanonicalServerUrl.

    it.each([
      ['an uppercase character', 'Bad-Slug'],
      ['an underscore', 'bad_slug'],
      ['a leading digit', '1bad'],
      ['a single character (regex floor is 2)', 'a'],
      ['65 characters (regex ceiling is 64)', `a${'b'.repeat(64)}`],
    ])('rejects an explicitly-supplied slug with %s — a direct service caller bypasses the DTO pipe', async (_label, slug) => {
      await expect(service.create(ORG, { name: 'x', slug }, USER)).rejects.toBeInstanceOf(BadRequestException);
      expect(serverRepo.save).not.toHaveBeenCalled();
    });

    it('accepts a boundary-length 64-char slug (negative control — the regex check must not over-reject)', async () => {
      const slug = `a${'b'.repeat(63)}`;
      expect(slug).toHaveLength(64);
      const result = await service.create(ORG, { name: 'x', slug }, USER);
      expect(result.slug).toBe(slug);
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

    // ---- direct-caller slug shape parity (mcpserverman-1-3) ----------------

    it('rejects a confirmed slug change whose value violates MCP_SERVER_SLUG_REGEX', async () => {
      await expect(service.update(ORG, 'server-1', { slug: 'Bad_Slug', confirmBreakingSlugChange: true }, USER)).rejects.toBeInstanceOf(BadRequestException);
      expect(serverRepo.save).not.toHaveBeenCalled();
      expect(serverStore[0].slug).toBe('hr-tools');
    });

    // ---- check-then-update slug race (mcpserverman-1-1) --------------------
    // create() has translated this since MCP-MINORS f; update()'s slug path
    // pre-checks against the READ REPLICA and then saved bare, so the loser of
    // a concurrent claim surfaced as a 500 (GlobalExceptionFilter has no
    // 23505 arm).

    it('409s (not 500s) when a concurrent write wins the (organizationId, slug) unique index between the pre-check and the save', async () => {
      serverRepo.save.mockRejectedValueOnce(uniqueViolation('uq_mcp_servers_org_slug'));

      const call = service.update(ORG, 'server-1', { slug: 'new-slug', confirmBreakingSlugChange: true }, USER);

      await expect(call).rejects.toBeInstanceOf(ConflictException);
      // Same error body the pre-check returns, so a client sees one shape either way.
      await expect(call).rejects.toMatchObject({ response: expect.objectContaining({ code: 'MCP_SERVER_SLUG_CONFLICT' }) as Record<string, unknown> });
    });

    it('does not emit mcp_server.updated when the save loses the slug race', async () => {
      serverRepo.save.mockRejectedValueOnce(uniqueViolation('uq_mcp_servers_org_slug'));
      await expect(service.update(ORG, 'server-1', { slug: 'new-slug', confirmBreakingSlugChange: true }, USER)).rejects.toBeInstanceOf(ConflictException);
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('rethrows a non-unique-violation DB error untouched (never masks an unrelated failure as a 409)', async () => {
      serverRepo.save.mockRejectedValueOnce(new Error('connection terminated'));
      await expect(service.update(ORG, 'server-1', { slug: 'new-slug', confirmBreakingSlugChange: true }, USER)).rejects.toThrow('connection terminated');
    });

    it('rethrows a unique violation on an update that leaves the slug alone — uq_mcp_servers_org_slug cannot fire there, so calling it a slug conflict would be a lie', async () => {
      serverRepo.save.mockRejectedValueOnce(uniqueViolation('some_other_index'));
      await expect(service.update(ORG, 'server-1', { name: 'Renamed' }, USER)).rejects.toBeInstanceOf(QueryFailedError);
    });

    // ---- no-op PATCH (mcpserverman-1-6) ------------------------------------

    it('an empty PATCH body neither saves nor emits, and returns the row as it stands', async () => {
      const result = await service.update(ORG, 'server-1', {}, USER);

      expect(serverRepo.save).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
      expect(result).toMatchObject({ mcpServerId: 'server-1', name: 'HR Tools', slug: 'hr-tools' });
    });

    it('a PATCH that re-submits every field with its CURRENT value is a no-op — no save, no mcp_server.updated with changedFields: []', async () => {
      const current = serverStore[0];

      await service.update(ORG, 'server-1', { name: current.name, description: current.description, mode: current.mode, syncTimeoutMs: current.syncTimeoutMs, isEnabled: current.isEnabled }, USER);

      expect(serverRepo.save).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('a PATCH carrying ONE genuinely-changed field still saves and emits, with only that field listed', async () => {
      const current = serverStore[0];

      await service.update(ORG, 'server-1', { name: 'Renamed', mode: current.mode, isEnabled: current.isEnabled }, USER);

      expect(serverRepo.save).toHaveBeenCalledTimes(1);
      expect(events.emit).toHaveBeenCalledWith(MCP_SERVER_EVENTS.UPDATED, expect.objectContaining({ changedFields: ['name'] }));
    });

    it('still rejects a blank name even though every other field is unchanged', async () => {
      await expect(service.update(ORG, 'server-1', { name: '   ' }, USER)).rejects.toBeInstanceOf(BadRequestException);
      expect(serverRepo.save).not.toHaveBeenCalled();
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

    // ---- disabledClientCount reports SUCCESSES, not enumerated (mcpserverman-1-3)
    // The disable loop swallows failures (best-effort), but the DELETED event
    // used to report `boundClients.length` — overstating the audit breadcrumb
    // count when a disable throws. It must count only successful disables.

    it('reports disabledClientCount as the number of SUCCESSFUL disables, not the enumerated count, when one disable throws', async () => {
      clientStore.push(makeClient({ clientId: 'client-a' }), makeClient({ clientId: 'client-b' }));
      // client-a fails, client-b succeeds -> exactly one successful disable.
      oauthClientService.disableClient.mockImplementation((id: string) => (id === 'client-a' ? Promise.reject(new Error('boom')) : Promise.resolve(undefined)));

      await service.delete(ORG, 'server-1', USER);

      expect(serverStore.find((s) => s.mcpServerId === 'server-1')).toBeUndefined();
      expect(events.emit).toHaveBeenCalledWith(MCP_SERVER_EVENTS.DELETED, expect.objectContaining({ disabledClientCount: 1 }));
    });

    it('404s org-scoped — no delete, no disable, no event for a foreign-org id', async () => {
      await expect(service.delete(OTHER_ORG, 'server-1', USER)).rejects.toBeInstanceOf(NotFoundException);
      expect(oauthClientService.disableClient).not.toHaveBeenCalled();
      expect(serverStore.find((s) => s.mcpServerId === 'server-1')).toBeDefined();
      expect(events.emit).not.toHaveBeenCalled();
    });

    // ---- writer-sourced client enumeration (mcpserverman-1-5) --------------
    // The disable loop's ONLY surviving purpose is the CLIENT_DISABLED audit
    // breadcrumb (the FK cascade removes the rows either way), so a client
    // that is committed but not yet replicated must not be skipped.

    it('enumerates bound clients through the WRITER, never the read replica', async () => {
      clientStore.push(makeClient({ clientId: 'client-a' }));

      await service.delete(ORG, 'server-1', USER);

      expect(clientWriteRepo.find).toHaveBeenCalledWith({ where: { organizationId: ORG, mcpServerId: 'server-1' } });
      expect(clientReadRepo.find).not.toHaveBeenCalled();
    });

    it('still audits a just-minted client the read replica has not caught up on yet', async () => {
      clientStore.push(makeClient({ clientId: 'client-replicated' }), makeClient({ clientId: 'client-just-minted' }));
      // The replica lags by exactly the fresh row — the failure mode the
      // finding describes.
      clientReadRepo.find.mockResolvedValueOnce([clientStore[0]]);

      await service.delete(ORG, 'server-1', USER);

      expect(oauthClientService.disableClient).toHaveBeenCalledWith('client-just-minted');
      expect(events.emit).toHaveBeenCalledWith(MCP_SERVER_EVENTS.DELETED, expect.objectContaining({ disabledClientCount: 2 }));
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

    it("setting an explicit override RE-POINTS that pairing's auto-assigned reservation to the override name", async () => {
      // Was a plain delete. The row is now the override's registry entry, so
      // uq_mstn_server_toolname can arbitrate override-vs-reservation claims
      // (mcpserverman-1-2); the pairing must end up holding exactly one name.
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));
      toolNameStore.push({ mcpServerToolNameId: 'r-1', mcpServerId: 'server-1', flowId: 'flow-1', toolName: 'auto_name' } as McpServerToolName);

      await service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE, toolName: 'chosen_name' }, USER);

      expect(toolNameRepo.upsert).toHaveBeenCalledWith({ mcpServerId: 'server-1', flowId: 'flow-1', toolName: 'chosen_name' }, { conflictPaths: ['mcpServerId', 'flowId'] });
      expect(toolNameRepo.delete).not.toHaveBeenCalled();
      expect(toolNameStore).toEqual([expect.objectContaining({ mcpServerToolNameId: 'r-1', flowId: 'flow-1', toolName: 'chosen_name' })]);
    });

    // ---- cross-table tool-name claim (mcpserverman-1-2) --------------------
    // uq_msf_server_toolname arbitrates override-vs-override only. The other
    // claimant for a name is McpServerToolsetService.persistReservations,
    // writing into a DIFFERENT table from a concurrent tools/list — nothing
    // spanned the two, so both could commit and assignToolNames (overrides
    // first) then silently suffixed the reservation holder to `<name>_2`.

    it('registers the override in mcp_server_tool_names in the SAME transaction as the assignment row', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));

      await service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE, toolName: 'get_worker' }, USER);

      expect(assignmentRepo.manager.transaction).toHaveBeenCalledTimes(1);
      expect(assignmentRepo.upsert).toHaveBeenCalledTimes(1);
      expect(toolNameRepo.upsert).toHaveBeenCalledWith({ mcpServerId: 'server-1', flowId: 'flow-1', toolName: 'get_worker' }, { conflictPaths: ['mcpServerId', 'flowId'] });
    });

    it('409s (not a silent rename) when a concurrent tools/list reserves the same name for ANOTHER flow between the pre-check and the write', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));
      // The pre-check at line ~591 saw nothing; persistReservations landed
      // flow-2's claim first, so OUR reservation insert trips uq_mstn_server_toolname.
      toolNameRepo.upsert.mockRejectedValueOnce(uniqueViolation('uq_mstn_server_toolname'));

      const call = service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE, toolName: 'get_worker' }, USER);

      await expect(call).rejects.toBeInstanceOf(ConflictException);
      await expect(call).rejects.toMatchObject({ response: expect.objectContaining({ code: 'MCP_TOOL_NAME_CONFLICT' }) as Record<string, unknown> });
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('does not touch mcp_server_tool_names for an assignment with no override', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));

      await service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE }, USER);

      expect(toolNameRepo.upsert).not.toHaveBeenCalled();
      expect(toolNameRepo.delete).not.toHaveBeenCalled();
    });

    it("clearing an override releases that pairing's registry row, so the flow draws a fresh derived name again", async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));
      assignStore.set('server-1|flow-1', makeAssignment({ flowId: 'flow-1', toolName: 'chosen_name' }));
      toolNameStore.push({ mcpServerToolNameId: 'r-1', mcpServerId: 'server-1', flowId: 'flow-1', toolName: 'chosen_name' } as McpServerToolName);

      await service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE }, USER);

      expect(toolNameRepo.delete).toHaveBeenCalledWith({ mcpServerId: 'server-1', flowId: 'flow-1' });
      expect(toolNameStore).toEqual([]);
    });

    it('re-submitting a no-override assignment leaves an AUTO-assigned reservation standing (negative control — only an override release drops a row)', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));
      assignStore.set('server-1|flow-1', makeAssignment({ flowId: 'flow-1', toolName: null }));
      toolNameStore.push({ mcpServerToolNameId: 'r-1', mcpServerId: 'server-1', flowId: 'flow-1', toolName: 'auto_name' } as McpServerToolName);

      await service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE }, USER);

      expect(toolNameRepo.delete).not.toHaveBeenCalled();
      expect(toolNameStore).toHaveLength(1);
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

    // ---- EXCLUDE must not carry a tool-name override (mcpserverman-1-1) -----
    // An EXCLUDE row never surfaces a tool, but the toolName-persist +
    // reservation-upsert used to run regardless of kind — so an EXCLUDE
    // carrying a toolName squatted that name in mcp_server_tool_names, which
    // McpServerToolsetService.assignToolNames then claims into its `used` set,
    // silently suffixing a legitimately-INCLUDEd flow whose derived name
    // matches to `<name>_2`. The fix rejects the malformed assignment outright.

    it('rejects an EXCLUDE assignment that carries a toolName — an excluded flow must never persist an override or a reservation to squat with', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));

      const call = service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.EXCLUDE, toolName: 'get_worker' }, USER);

      await expect(call).rejects.toBeInstanceOf(BadRequestException);
      await expect(call).rejects.toMatchObject({ response: expect.objectContaining({ code: 'MCP_EXCLUDE_TOOLNAME_NOT_ALLOWED' }) as Record<string, unknown> });
      // Nothing persisted: no mcp_server_flows row, no reservation, no event.
      expect(assignStore.size).toBe(0);
      expect(toolNameRepo.upsert).not.toHaveBeenCalled();
      expect(toolNameStore).toEqual([]);
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('rejects an EXCLUDE assignment that carries a toolDescription too (both overrides are INCLUDE-only)', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));

      const call = service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.EXCLUDE, toolDescription: 'a description' }, USER);

      await expect(call).rejects.toBeInstanceOf(BadRequestException);
      await expect(call).rejects.toMatchObject({ response: expect.objectContaining({ code: 'MCP_EXCLUDE_TOOLNAME_NOT_ALLOWED' }) as Record<string, unknown> });
      expect(assignStore.size).toBe(0);
    });

    it('still accepts an EXCLUDE with an explicit toolName: null (negative control — only a non-null override is rejected)', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: null }));

      const result = await service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.EXCLUDE, toolName: null, toolDescription: null }, USER);

      expect(result).toEqual({ kind: McpServerFlowKindENUM.EXCLUDE, toolName: null, toolDescription: null, enabled: true });
    });

    it('control: an INCLUDE assignment with a toolName still persists the override AND its reservation (the guard is EXCLUDE-only)', async () => {
      flowStore.push(makeFlow({ flowId: 'flow-1', publishedVersionId: 'version-1' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1' }));

      const result = await service.assignFlow(ORG, 'server-1', 'flow-1', { kind: McpServerFlowKindENUM.INCLUDE, toolName: 'get_worker' }, USER);

      expect(result.toolName).toBe('get_worker');
      expect(assignStore.get('server-1|flow-1')).toMatchObject({ kind: McpServerFlowKindENUM.INCLUDE, toolName: 'get_worker' });
      expect(toolNameRepo.upsert).toHaveBeenCalledWith({ mcpServerId: 'server-1', flowId: 'flow-1', toolName: 'get_worker' }, { conflictPaths: ['mcpServerId', 'flowId'] });
      expect(events.emit).toHaveBeenCalledWith(MCP_SERVER_EVENTS.FLOW_ASSIGNED, expect.objectContaining({ toolName: 'get_worker' }));
    });

    it("end-to-end (real toolset): a rejected EXCLUDE+toolName cannot steal a legit flow's derived name — pre-fix it suffixed the victim to `<name>_2`", async () => {
      // ALL_EXCEPT server: flow-1 "Get Worker" derives to `get_worker`. flow-2
      // is the one an admin (mis)tries to EXCLUDE while assigning it flow-1's
      // derived name — pre-fix that persisted an override + reservation for
      // flow-2, and resolveToolset's real dedup then renamed flow-1 to
      // `get_worker_2`. A REAL McpServerToolsetService over the same stores
      // exercises that dedup end-to-end (the injected toolset is a mock).
      serverStore[0] = makeServer({ mcpServerId: 'server-1', slug: 'hr-tools', mode: McpServerModeENUM.ALL_EXCEPT });
      flowStore.push(makeFlow({ flowId: 'flow-1', name: 'Get Worker', publishedVersionId: 'version-1' }), makeFlow({ flowId: 'flow-2', name: 'Excluded Flow', publishedVersionId: 'version-2' }));
      versionStore.push(makeVersion({ flowVersionId: 'version-1', flowId: 'flow-1' }), makeVersion({ flowVersionId: 'version-2', flowId: 'flow-2' }));

      // The fakes intentionally implement only the subset of Repository the
      // service touches; the DI `useValue` path elsewhere is untyped, but a
      // direct `new` is strictly checked — so cast each arg.
      const realToolset = new McpServerToolsetService(
        assignmentRepo as unknown as Repository<McpServerFlow>,
        toolNameRepo as unknown as Repository<McpServerToolName>,
        toolNameRepo as unknown as Repository<McpServerToolName>,
        flowRepo as unknown as Repository<Flow>,
        versionRepo as unknown as Repository<FlowVersion>,
      );

      // The fix rejects this; pre-fix it persisted flow-2's squatting override + reservation.
      let caught: unknown;
      await service.assignFlow(ORG, 'server-1', 'flow-2', { kind: McpServerFlowKindENUM.EXCLUDE, toolName: 'get_worker' }, USER).catch((e) => {
        caught = e;
      });

      const resolved = await realToolset.resolveToolset(serverStore[0]);
      // Victim keeps its clean derived name. (Pre-fix: `get_worker_2` -> RED.)
      expect(resolved.find((t) => t.flowId === 'flow-1')?.toolName).toBe('get_worker');
      expect(caught).toBeInstanceOf(BadRequestException);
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
      expect(events.emit).not.toHaveBeenCalled();
    });

    // ---- override registry release (mcpserverman-1-2) ----------------------

    it('releases the registry row of an assignment that carried an override', async () => {
      assignStore.set('server-1|flow-1', makeAssignment({ flowId: 'flow-1', toolName: 'chosen_name' }));
      toolNameStore.push({ mcpServerToolNameId: 'r-1', mcpServerId: 'server-1', flowId: 'flow-1', toolName: 'chosen_name' } as McpServerToolName);

      await service.removeFlow(ORG, 'server-1', 'flow-1', USER);

      expect(toolNameStore).toEqual([]);
    });

    it('leaves an AUTO-assigned reservation standing when the removed assignment had no override — an ALL_EXCEPT flow keeps its advertised name after a carve-out is lifted', async () => {
      assignStore.set('server-1|flow-1', makeAssignment({ flowId: 'flow-1', kind: McpServerFlowKindENUM.EXCLUDE, toolName: null }));
      toolNameStore.push({ mcpServerToolNameId: 'r-1', mcpServerId: 'server-1', flowId: 'flow-1', toolName: 'auto_name' } as McpServerToolName);

      await service.removeFlow(ORG, 'server-1', 'flow-1', USER);

      expect(toolNameStore).toHaveLength(1);
      expect(toolNameRepo.delete).not.toHaveBeenCalled();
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

    // ---- batched fan-out (mcpserverman-1-4) --------------------------------
    // The per-row approximation used to issue one assignments query per server
    // plus one flow count per ALL_EXCEPT server, all under an unbounded
    // Promise.all. The counts below are the real check: batching that groups
    // assignments to the wrong server, or reuses one server's rows for
    // another, changes them.

    /** Three servers with deliberately different membership so a mis-grouped batch cannot produce the same answer. */
    function seedThreeServers(): void {
      serverStore.length = 0;
      serverStore.push(
        makeServer({ mcpServerId: 'server-sel', slug: 'sel', mode: McpServerModeENUM.SELECTED }),
        makeServer({ mcpServerId: 'server-all', slug: 'all', mode: McpServerModeENUM.ALL_EXCEPT }),
        makeServer({ mcpServerId: 'server-empty', slug: 'empty', mode: McpServerModeENUM.SELECTED }),
      );
      flowStore.push(makeFlow({ flowId: 'flow-1' }), makeFlow({ flowId: 'flow-2' }), makeFlow({ flowId: 'flow-3' }), makeFlow({ flowId: 'flow-4' }));
      // server-sel: two enabled INCLUDEs + one disabled INCLUDE -> 2
      assignStore.set('server-sel|flow-1', makeAssignment({ mcpServerId: 'server-sel', flowId: 'flow-1', kind: McpServerFlowKindENUM.INCLUDE, enabled: true }));
      assignStore.set('server-sel|flow-2', makeAssignment({ mcpServerId: 'server-sel', flowId: 'flow-2', kind: McpServerFlowKindENUM.INCLUDE, enabled: true }));
      assignStore.set('server-sel|flow-3', makeAssignment({ mcpServerId: 'server-sel', flowId: 'flow-3', kind: McpServerFlowKindENUM.INCLUDE, enabled: false }));
      // server-all: one EXCLUDE against 4 org flows -> 3
      assignStore.set('server-all|flow-1', makeAssignment({ mcpServerId: 'server-all', flowId: 'flow-1', kind: McpServerFlowKindENUM.EXCLUDE }));
      // server-empty: no rows at all -> 0
    }

    it("loads every row's assignments in ONE query and the org flow total ONCE, whatever the page size", async () => {
      seedThreeServers();

      const rows = await service.list(ORG);

      expect(assignmentRepo.find).toHaveBeenCalledTimes(1);
      const where = assignmentRepo.find.mock.calls[0][0].where as unknown as { mcpServerId: { value: string[] } };
      expect([...where.mcpServerId.value].sort()).toEqual(['server-all', 'server-empty', 'server-sel']);
      expect(flowRepo.count).toHaveBeenCalledTimes(1);
      expect(flowRepo.count).toHaveBeenCalledWith({ where: { organizationId: ORG } });
      expect(rows).toHaveLength(3);
    });

    it("attributes each server's assignments to the right row (batching must not bleed across servers)", async () => {
      seedThreeServers();

      const byId = new Map((await service.list(ORG)).map((r) => [r.mcpServerId, r.toolCount]));

      expect(byId.get('server-sel')).toBe(2);
      expect(byId.get('server-all')).toBe(3);
      expect(byId.get('server-empty')).toBe(0);
    });

    it('does not count org flows at all when no row is in ALL_EXCEPT mode', async () => {
      serverStore.push(makeServer({ mcpServerId: 'server-2', slug: 'two', mode: McpServerModeENUM.SELECTED }));
      flowStore.push(makeFlow({ flowId: 'flow-1' }));

      await service.list(ORG);

      expect(flowRepo.count).not.toHaveBeenCalled();
    });

    it('issues no child queries at all for an org with no servers', async () => {
      serverStore.length = 0;

      expect(await service.list(ORG)).toEqual([]);
      expect(assignmentRepo.find).not.toHaveBeenCalled();
      expect(flowRepo.count).not.toHaveBeenCalled();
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
