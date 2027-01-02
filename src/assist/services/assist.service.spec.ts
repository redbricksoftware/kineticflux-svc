import { recorderWithSlowTokenSvc } from '../../../test/helpers/usageOutboxKit.js';
import { jest as jestEsm } from '@jest/globals';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { z } from 'zod';
import type Anthropic from '@anthropic-ai/sdk';
import { AssistMessageRoleENUM, AssistProviderENUM, AssistToolNameENUM, InputTypeENUM, PermissionENUM } from '@kineticflux/shared-dto';
import type { AssistOrgConfig, UserPermissionEntryDTO } from '@kineticflux/shared-dto';
import { TokenBudgetBlockerENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { EntityManager, Repository } from 'typeorm';
import { FindOperator } from 'typeorm';
import type { AssistService as AssistServiceType } from './assist.service.js';
import { FLOW_IO_TYPE_VOCABULARY_HINT } from '../../flows/services/flowInterface.util.js';
import type { ResolvedAssistConfig } from '../../assist-config/services/assist-config.service.js';
import type { AssistUserConfigService } from '../../assist-config/services/assist-user-config.service.js';
import { AssistStreamService, type SseSink } from './assist-stream.service.js';
import { CostCalculatorService } from './cost-calculator.service.js';
import { CanvasSummaryService } from './canvas-summary.service.js';
import { PricingCacheService } from '../../cost/pricing-cache.service.js';
import { ASSIST_EVENTS } from '../events/assist.events.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { AssistConversation } from '../entities/assist-conversation.entity.js';
import type { AssistMessage } from '../entities/assist-message.entity.js';
import type { BudgetGate } from '../../budget/services/budgetGate.service.js';
import { BudgetExceededException } from '../../budget/exceptions/budgetExceeded.exception.js';
import { BudgetGateUnavailableException } from '../../budget/exceptions/budgetGateUnavailable.exception.js';
import type { UserService } from '../../auth/services/user.service.js';
import type { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import type { RunsQueryService } from '../../runs/services/runsQuery.service.js';
import type { RunsRerunService } from '../../runs/services/runsRerun.service.js';
import type { RunsCancelService } from '../../runs/services/runsCancel.service.js';
import type { RunInspectorService } from '../../runs/services/runInspector.service.js';
import type { AssistTurnLock, TurnLease } from './assist-turn-lock.service.js';
import type { AssistUndoService } from './assist-undo.service.js';
import type { AssistCompactionService } from './assist-compaction.service.js';
import type { AssistUsageRecorder } from '../usage/assistUsageRecorder.service.js';
import type { CreditHoldHeartbeat } from '../../budget/services/creditHoldHeartbeat.service.js';
import type { OrgConversationTitleService } from './org-conversation-title.service.js';
import { AnthropicProvider } from '../llm/anthropic.provider.js';
import type { LlmProvider } from '../llm/types.js';
import { getImpersonationContext, withImpersonationContext } from '../../platform/helpers/impersonationContext.als.js';

// A minimal Anthropic-client stand-in: only `messages.stream` is exercised.
interface AnthropicLike {
  messages: { stream: jest.Mock };
}
// `buildProvider`/`resolveOrThrow`/`setAssistUserConfigForTest`
// are private/internal on the SUT; a standalone view (NOT an intersection — intersecting
// a public method onto a private one yields an error type) exposes them to the test.
interface SvcWithSpies {
  buildProvider: (resolved: { provider: AssistProviderENUM; apiKey: string; baseUrl: string | null }) => Promise<LlmProvider>;
  resolveOrThrow: (orgId: string, userId: string) => Promise<unknown>;
  setAssistUserConfigForTest: (svc: AssistUserConfigService) => void;
}
// The fake Anthropic client (messages.stream/.create mocks) is wrapped in a real
// AnthropicProvider, so every existing raw-Anthropic-event mock flows through the
// adapter unchanged and runTurn consumes the normalized LlmStreamEvents.
function spyBuildClient(svc: AssistServiceType, client: AnthropicLike): void {
  jest.spyOn(svc as unknown as SvcWithSpies, 'buildProvider').mockResolvedValue(new AnthropicProvider(client as unknown as Anthropic));
}

// ─── ESM mock setup ───────────────────────────────────────────────────────────
//
// The special "outputSchema dispatch validation" describe block needs to run
// AssistService against a FAKE tool registry. Since the SUT statically imports
// ASSIST_TOOLS from ../tools/registry.js we must:
//   1. Register a single jest.unstable_mockModule at top level (before the SUT
//      import) with a factory that reads `assistToolsOverride` lazily. When null
//      it falls back to the real registry — the 26 real-registry tests use this
//      path. When set, the factory returns the fake tools after resetModules
//      re-runs it.
//   2. Import AssistService dynamically after the mock registration.
//
// Using import.meta.url to build an absolute file:// URL avoids the jest quirk
// where top-level unstable_mockModule resolves relative paths from the setup-
// file context rather than the spec-file context.

type RegistryTools = {
  name: AssistToolNameENUM;
  description: string;
  inputSchema: z.ZodTypeAny;
  outputSchema: z.ZodTypeAny;
  mcpReadOnly: boolean;
  surfaces: ReadonlyArray<'flow' | 'org' | 'popover'>;
  // Real handlers receive (args, ctx); most fakes here ignore both, so accept any arity.
  handler: (...args: never[]) => Promise<unknown>;
  requiredPermissions?: PermissionENUM | PermissionENUM[];
}[];

let assistToolsOverride: RegistryTools | null = null;

// ── ESM mock: assertPublicUrlAsync from shared-dto/network ───────────────────
// Used by assertAssistBaseUrlAllowed (the assist-config resolve-path guard) —
// NOT by AssistService.buildProvider, which routes its own baseUrl SSRF gate
// through resolveAndValidatePinnedTarget (see the fetchPinned.ts mock below).
// Kept here because other AssistService paths reach assertAssistBaseUrlAllowed
// indirectly. Default: resolves (public host). Tests override per-case to reject.
const assertPublicUrlAsyncMock = jestEsm.fn<(url: string, field: string) => Promise<void>>().mockResolvedValue(undefined);
jestEsm.unstable_mockModule('@kineticflux/shared-dto/network', () => ({
  assertPublicUrlAsync: assertPublicUrlAsyncMock,
  assertPublicUrlSync: jest.fn().mockReturnValue(undefined),
  // fetchPinned (via shared/network/fetchPinned.ts) imports isBlockedIp +
  // normalizeNumericHost; include them so the ESM mock doesn't reject.
  isBlockedIp: jest.fn().mockReturnValue(false),
  normalizeNumericHost: jest.fn((h: string) => h),
  stripTrailingDots: jest.fn((h: string) => h.replace(/\.+$/, '')),
}));

// ── ESM mock: shared/network/fetchPinned.ts (LOCAL module, not shared-dto) ───
// AssistService.buildProvider's actual baseUrl SSRF gate is
// provider.factory.ts's buildApiKeyClient, which calls
// resolveAndValidatePinnedTarget directly — not assertAssistBaseUrlAllowed /
// assertPublicUrlAsync (the mock above). resolveAndValidatePinnedTarget does a
// REAL `dns.lookup` for any non-literal-IP, non-localhost hostname (e.g.
// 'ollama.example.com'), which is unresolvable outside a controlled DNS zone —
// mocking it here is what makes the buildProvider specs hermetic. Default:
// resolves to a harmless RFC 5737 TEST-NET-3 address so callers that don't care
// about the exact pinned address (every buildProvider test — none inspect the
// constructed client's baseURL/dispatcher) get a working PinnedTarget without
// touching the network. buildPinnedAgent/pinnedFetch are stubbed too since
// buildApiKeyClient always calls them next; neither performs I/O just by being
// referenced — no buildProvider test actually issues an HTTP request.
const resolveAndValidatePinnedTargetMock = jestEsm
  .fn<(rawUrl: string, field?: string, allowPrivateTargets?: boolean) => Promise<{ url: string; addresses: ReadonlyArray<{ address: string; family: number }> }>>()
  .mockImplementation((rawUrl: string) => Promise.resolve({ url: rawUrl, addresses: [{ address: '203.0.113.10', family: 4 }] }));
jestEsm.unstable_mockModule(new URL('../../shared/network/fetchPinned.ts', import.meta.url).href, () => ({
  resolveAndValidatePinnedTarget: resolveAndValidatePinnedTargetMock,
  buildPinnedAgent: jest.fn().mockReturnValue({}),
  pinnedFetch: jest.fn(),
  // Unused by buildProvider but statically re-exported/imported elsewhere in
  // AssistService's transitive graph (assist-user-config -> ... -> other
  // fetchPinned consumers); the mock factory must provide every named export
  // fetchPinned.ts has or ESM linking fails with "does not provide an export
  // named X" for whichever one is missing, regardless of whether this spec
  // file's tests actually exercise that path.
  fetchPinned: jest.fn(),
  resolveAllAddresses: jest.fn().mockResolvedValue([{ address: '203.0.113.10', family: 4 }]),
  SsrfPolicyError: class SsrfPolicyError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'SsrfPolicyError';
    }
  },
  RedirectPolicyError: class RedirectPolicyError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'RedirectPolicyError';
    }
  },
}));

// This spec used to stub `@kineticflux/runner` with an empty manifest array,
// because RunsEnqueueService's ALL_MANIFESTS import pulled the whole connector
// barrel — including snowflake-sdk, whose import-time telemetry resolved after
// the jest ESM teardown and corrupted the module registry (it surfaced as a
// spurious "does not provide an export named 'assertPublicUrlSync'"). That
// import is now `@kineticflux/runner/manifests`, pure data, so the stub is gone.

// Import the real registry BEFORE registering the mock so jest hasn't yet
// installed the interceptor and we get the genuine module.  We capture
// ASSIST_TOOLS from it so the mock factory can fall back to real tools.
const { ASSIST_TOOLS: realAssistTools } = await import('../tools/registry.js');

jestEsm.unstable_mockModule(new URL('../tools/registry.ts', import.meta.url).href, () => ({
  // Synchronous getter: returns override when set (fake-registry test),
  // or the real tools captured above.
  get ASSIST_TOOLS() {
    return assistToolsOverride ?? realAssistTools;
  },
  offeredAssistTools: () => assistToolsOverride ?? realAssistTools,
}));

// SUT imported dynamically after the mock so it picks up the intercepted registry.
// describeFlowPersistError/endsInterrogative come from this SAME dynamic import
// (not a static top-of-file import) so assist.service.ts's whole module graph —
// including provider.factory.ts -> fetchPinned.ts -> @kineticflux/shared-dto/network
// — resolves AFTER every unstable_mockModule above has registered. A static import
// of this module anywhere in the file hoists ahead of these mock registrations
// (ESM modules link+evaluate before the importing module's own top-level code
// runs), silently loading the REAL fetchPinned.ts/shared-dto/network with no
// mock applied — which is what let the buildProvider specs' real `dns.lookup`
// calls through despite the mocks above appearing to cover them.
const { ASSIST_STREAM_STALLED_CODE, AssistService, describeFlowPersistError, endsInterrogative, STREAM_IDLE_TIMEOUT_MS, TURN_BUDGET_MS } = await import('./assist.service.js');

// Convenience type aliases for the private-interface constructor params that
// are not exported from assist.service.ts. Using ConstructorParameters lets us
// extract the exact expected type without duplicating interface declarations.
type P = ConstructorParameters<typeof AssistService>;
type SecretRefsServiceP = P[11];
type ComponentsServiceP = P[12];
type ComponentAIMetadataServiceP = P[13];
type ConnectorInstanceServiceP = P[14];
// P[15] = assistUserConfig (T4), P[16] = ConnectorRegistryService
type ConnectorRegistryServiceP = P[16];

// Constructs a fully-stubbed AssistService (all 26 deps null) for tests that only
// exercise buildClient / resolveOrThrow with a per-test injected config.
function newStubSvc(): SvcWithSpies {
  const nulls = Array.from({ length: 30 }, () => null) as unknown as ConstructorParameters<typeof AssistService>;
  return new AssistService(...nulls) as unknown as SvcWithSpies;
}

// The AssistOrgConfig 'read' repo injected into AssistService. Production never sees
// undefined (DI fails at boot otherwise), so loadAutonomyOverrides reads it without a
// guard — the test harness therefore injects a real mock whose findOne returns null
// (→ resolveAutonomyCaps falls back to the conservative platform defaults).
const nullOrgConfigRead = { findOne: () => Promise.resolve(null) } as unknown as Repository<AssistOrgConfig>;

function fakeAssistUndoService(): AssistUndoService {
  return {
    captureIfChanged: jest.fn().mockResolvedValue(undefined),
    graphBeforePause: jest.fn().mockResolvedValue(null),
    clearForConversation: jest.fn().mockResolvedValue(undefined),
  } as unknown as AssistUndoService;
}

function fakeAssistCompaction(summaryUsage = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 }): AssistCompactionService {
  return {
    maybeCompact: jest.fn((_conv: unknown, msgs: unknown[]) => Promise.resolve({ summary: null, verbatimMessages: msgs, summaryUsage })),
  } as unknown as AssistCompactionService;
}

// Default no-op title-gen stub for describe blocks that don't exercise Task 4's
// lazy-create/title behavior. The org-surface block below builds its own spy-able
// instance so tests can assert invocation.
function fakeOrgTitleService(): OrgConversationTitleService {
  return { generateAndPersist: jest.fn().mockResolvedValue(undefined) } as unknown as OrgConversationTitleService;
}

// Default no-op metering stub. The turn always posts its spend to token-svc on a
// completed turn, so every construction needs one; the metering describe block
// below builds its own spy-able instances to assert the POST body.
function fakeUsageRecorder(recordAssistUsage: jest.Mock = jest.fn().mockResolvedValue('posted')): AssistUsageRecorder {
  return { recordAssistUsage } as unknown as AssistUsageRecorder;
}

/** No other turn is running. The lock itself is tested in assist-turn-lock.int-spec.ts and assist-disconnect.e2e-spec.ts. */
const noTakeover = () => Promise.resolve();
const freeTurnLock = { run: (_org: string, _subject: string, _left: AbortSignal, _onLost: () => void, turn: (lease: TurnLease) => Promise<void>) => turn({ guard: noTakeover, isLost: () => false, end: noTakeover }) } as unknown as AssistTurnLock;

/**
 * Default credit-heartbeat stub. Records which holds were started and how many
 * times a handle was stopped — the turn MUST stop its handle on every terminal
 * path, or the interval keeps extending a hold for work that already finished.
 *
 * Plain counters rather than jest.Mocks: reading `heartbeat.start` off a
 * class-typed object trips @typescript-eslint/unbound-method.
 */
interface FakeHeartbeat {
  started: Array<{ orgId: string; reservationId: string }>;
  stopped: number;
  asService: CreditHoldHeartbeat;
}

function fakeCreditHeartbeat(alive = true): FakeHeartbeat {
  const hb: FakeHeartbeat = {
    started: [],
    stopped: 0,
    asService: null as unknown as CreditHoldHeartbeat,
  };
  hb.asService = {
    start: (orgId: string, reservationId: string) => {
      hb.started.push({ orgId, reservationId });
      return {
        reservationId,
        isAlive: () => alive,
        stop: () => {
          hb.stopped += 1;
        },
      };
    },
  } as unknown as CreditHoldHeartbeat;
  return hb;
}

/** First argument of a mock's first call, typed — `mock.calls[0][0]` is `any`. */
function firstCallArg(mock: jest.Mock): Record<string, unknown> {
  return (mock.mock.calls as unknown as unknown[][])[0][0] as Record<string, unknown>;
}

function makeCache(): PricingCacheService {
  const table: Record<string, { inputPerMtok: number; outputPerMtok: number }> = {
    'claude-opus-5-6': { inputPerMtok: 5.0, outputPerMtok: 25.0 },
    'claude-sonnet-5-6': { inputPerMtok: 3.0, outputPerMtok: 15.0 },
    'claude-haiku-5-5': { inputPerMtok: 1.0, outputPerMtok: 5.0 },
  };
  return {
    lookup: jest.fn((id: string) => table[id] ?? null),
    isKnown: jest.fn((id: string) => id in table),
    list: jest.fn(() => Object.entries(table).map(([id, p]) => ({ id, ...p }))),
  } as unknown as PricingCacheService;
}

// ─── In-memory fakes ──────────────────────────────────────────────────────────

interface ConvRow {
  id: string;
  organizationId: string;
  flowId: string | null;
  // O4: kind/ownerUserId support the ORG conversation surface. FLOW rows leave
  // them undefined; the in-memory matchWhere only compares keys present in the
  // `where`, so FLOW queries (no kind/ownerUserId predicate) are unaffected.
  kind?: string;
  ownerUserId?: string | null;
  createdByUserId: string;
  greeted: boolean;
  archived: boolean;
  // Task 3: list-pane label + soft delete. Undefined on every pre-existing
  // fixture (no test seeds them), matching summarizedThroughMessageId below.
  title?: string | null;
  deletedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
  // SVC-PERF-005: the compaction summary pointer. Undefined on every existing
  // fixture (no test seeds it), so loadMessagesForTurn's bounded-query branch
  // is exercised only by the dedicated tests that set it explicitly.
  summarizedThroughMessageId?: string | null;
}

interface MsgRow {
  id: string;
  conversationId: string;
  organizationId: string;
  role: AssistMessageRoleENUM | string;
  blocks: unknown[];
  createdAt: Date;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheCreationTokens?: number | null;
  cacheReadTokens?: number | null;
  costUsd: string | null;
  modelId: string | null;
}

function fakeRepoFactory() {
  const conversations: ConvRow[] = [];
  const messages: MsgRow[] = [];
  let n = 0;

  function matchWhere<T extends Record<string, unknown>>(row: T, where: Record<string, unknown>): boolean {
    return Object.entries(where).every(([k, v]) => {
      // SVC-PERF-005: loadMessagesForTurn bounds its query with a TypeORM
      // MoreThanOrEqual(createdAt) operator instead of a plain value.
      if (v instanceof FindOperator) {
        if (v.type === 'moreThanOrEqual') return (row[k] as Date).getTime() >= (v.value as Date).getTime();
        // Task 3: getOrgConversationById/deleteOrgConversation scope on
        // `deletedAt: IsNull()` — matches rows where the column is null/unset.
        if (v.type === 'isNull') return row[k] === null || row[k] === undefined;
        return false;
      }
      return row[k] === v;
    });
  }

  const conv = {
    findOne: (opts: { where: Record<string, unknown> }) => Promise.resolve(conversations.find((c) => matchWhere(c as unknown as Record<string, unknown>, opts.where))),
    save: (row: Partial<ConvRow>) => {
      const existing = row.id ? conversations.find((c) => c.id === row.id) : null;
      if (existing) {
        Object.assign(existing, row, { updatedAt: new Date() });
        return Promise.resolve(existing);
      }
      const created: ConvRow = {
        id: row.id ?? `conv-${++n}`,
        organizationId: row.organizationId ?? '',
        // O4: preserve null faithfully (ORG rows carry flowId=null); FLOW rows
        // still default to '' when unset, matching the prior fake behavior.
        flowId: row.flowId === null ? null : (row.flowId ?? ''),
        kind: row.kind,
        ownerUserId: row.ownerUserId,
        createdByUserId: row.createdByUserId ?? '',
        greeted: row.greeted ?? false,
        archived: row.archived ?? false,
        title: row.title ?? null,
        deletedAt: row.deletedAt ?? null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      conversations.push(created);
      return Promise.resolve(created);
    },
    // Task 3: deleteOrgConversation's soft delete (`update({id, organizationId}, {deletedAt})`).
    update: (where: { id: string; organizationId?: string }, partial: Partial<ConvRow>) => {
      const row = conversations.find((c) => matchWhere(c as unknown as Record<string, unknown>, where));
      if (row) Object.assign(row, partial);
      return Promise.resolve({ affected: row ? 1 : 0 });
    },
    // The transaction that takes an answer. The lock itself is proven in the e2e suite.
    manager: {
      transaction: <T>(run: (m: unknown) => Promise<T>): Promise<T> => run({ getRepository: (entity: { name: string }) => (entity.name === 'AssistMessage' ? msg : conv) }),
    },
    find: (opts: { where: Record<string, unknown>; order?: unknown }) => Promise.resolve(conversations.filter((c) => matchWhere(c as unknown as Record<string, unknown>, opts.where))),
  };

  const msg = {
    // Every account is active.
    manager: { countBy: (_entity: unknown, { userId }: { userId: { value: string[] } }) => Promise.resolve(userId.value.length) },
    find: (opts: { where: Record<string, unknown>; order?: unknown }) => Promise.resolve(messages.filter((m) => matchWhere(m as unknown as Record<string, unknown>, opts.where)).sort((a, b) => +a.createdAt - +b.createdAt)),
    // SVC-PERF-005: loadMessagesForTurn looks up the summary-pointer message's
    // createdAt via findOne before bounding the main history query.
    findOne: (opts: { where: Record<string, unknown>; select?: unknown }) => Promise.resolve(messages.find((m) => matchWhere(m as unknown as Record<string, unknown>, opts.where))),
    save: (row: Partial<MsgRow>) => {
      const id = row.id ?? `msg-${++n}`;
      const created: MsgRow = {
        id,
        conversationId: row.conversationId ?? '',
        organizationId: row.organizationId ?? '',
        role: row.role ?? AssistMessageRoleENUM.USER,
        blocks: row.blocks ?? [],
        createdAt: new Date(),
        inputTokens: row.inputTokens ?? null,
        outputTokens: row.outputTokens ?? null,
        costUsd: row.costUsd ?? null,
        modelId: row.modelId ?? null,
      };
      messages.push(created);
      return Promise.resolve(created);
    },
  };

  return { conv, msg, conversations, messages };
}

// ─── AssistUserConfigService fake helpers ─────────────────────────────────────

function fakeUserResolver(result: ResolvedAssistConfig): AssistUserConfigService {
  return { resolveForUser: jest.fn().mockResolvedValue(result) } as unknown as AssistUserConfigService;
}

const defaultOkResult: ResolvedAssistConfig = {
  status: 'OK',
  provider: AssistProviderENUM.ANTHROPIC,
  modelId: 'claude-opus-5-6',
  apiKey: 'sk-ant-test',
  baseUrl: null,
  source: 'org',
};

const defaultOkUserResolver = fakeUserResolver(defaultOkResult);

// ─── Functional stubs for the deps greet/load/reset actually exercise ─────────

function fakeFlowsService() {
  return {
    getById: (_orgId: string, flowId: string) => Promise.resolve({ id: flowId, flowVersionId: 'v1', data: { nodes: [], edges: [] }, basedOnTemplateId: null }),
    graphsSavedSince: () => Promise.resolve([]),
    graphOfVersion: () => Promise.resolve(null),
    currentVersion: () => Promise.resolve(null),
    updateData: (_orgId: string, _flowId: string, _data: unknown) => Promise.resolve({ flowVersionId: 'v2', triggerSecrets: [] }),
    publish: (_orgId: string, _flowId: string, _actorUserId: string) => Promise.resolve({ publishedVersionId: 'v1', publishedVersionNumber: 1, publishedAt: new Date() }),
  };
}

function fakeFlowsServiceThatThrows(error: Error) {
  return {
    getById: (_orgId: string, _flowId: string) => Promise.reject(error),
    graphsSavedSince: () => Promise.resolve([]),
    graphOfVersion: () => Promise.resolve(null),
    currentVersion: () => Promise.resolve(null),
    updateData: (_orgId: string, _flowId: string, _data: unknown) => Promise.resolve({ flowVersionId: 'v2', triggerSecrets: [] }),
    publish: (_orgId: string, _flowId: string, _actorUserId: string) => Promise.resolve({ publishedVersionId: 'v1', publishedVersionNumber: 1, publishedAt: new Date() }),
  };
}

function fakeTemplatesService() {
  return {
    listForOrg: (_orgId: string) => Promise.resolve([]),
    getById: (_orgId: string, _id: string) => Promise.resolve(null),
    applyTo: (_orgId: string, _id: string) => Promise.resolve({ vertices: [], edges: [] }),
  };
}

function fakeFlowTemplateContext() {
  return {
    buildContext: (_orgId: string, _flowId: string, _flows: unknown, _templates: unknown) => Promise.resolve(''),
  };
}

// Returns a UserService stub that resolves with the given permission entries.
// Defaults to the rights that the routes of the two chats ask for.
function fakeUserService(perms: UserPermissionEntryDTO[] = [{ organizationId: 'org-1', permissions: [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT] }]): UserService {
  return { computeUserPermissions: jest.fn().mockResolvedValue(perms) } as unknown as UserService;
}

// An "authorized assist user" snapshot for the dispatch/streaming/redaction/budget
// blocks below. Those tests drive the agentic loop through real tools and assume an
// actor allowed to use them — they are NOT exercising the per-tool RBAC gate (that
// lives in its own `per-tool RBAC gate (Task 6)` describe block). The per-tool gate
// (U3) added `requiredPermissions` to the tools these blocks invoke
// (request_user_input → FLOW_EDIT, create_connector_instance → CONNECTOR_MANAGE,
// list_categories → FLOW_READ), so the actor must hold that union or the gate
// denies the call, the deferred/handler path never runs, and the loop spins into a
// second (unstubbed) Anthropic turn. Granting the union restores the original
// happy-path intent without weakening any assertion.
const AUTHORIZED_ASSIST_PERMS: UserPermissionEntryDTO[] = [{ organizationId: 'org-1', permissions: [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT, PermissionENUM.CONNECTOR_MANAGE] }];

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('AssistService — greet/load/reset', () => {
  let svc: AssistServiceType;
  let repos: ReturnType<typeof fakeRepoFactory>;
  const events: Array<{ name: string; payload: unknown }> = [];
  const eventEmitter = {
    emit: (name: string, payload: unknown) => {
      events.push({ name, payload });
      return true;
    },
  };

  beforeEach(() => {
    repos = fakeRepoFactory();
    events.length = 0;
    svc = new AssistService(
      repos.conv as unknown as Repository<AssistConversation>, // convRepo (default)
      repos.conv as unknown as Repository<AssistConversation>, // convRepoRead
      repos.msg as unknown as Repository<AssistMessage>, // msgRepo (default)
      repos.msg as unknown as Repository<AssistMessage>, // msgRepoRead
      eventEmitter as unknown as KFEventEmitterV2,
      {} as unknown as CostCalculatorService, // unused by greet/load/reset
      {} as unknown as CanvasSummaryService, // unused
      fakeFlowTemplateContext(),
      {} as unknown as AssistStreamService, // unused
      fakeFlowsService(),
      fakeTemplatesService(),
      {} as unknown as SecretRefsServiceP, // unused
      { listManifests: () => [] }, // unused
      {} as unknown as ComponentAIMetadataServiceP, // unused
      {} as unknown as ConnectorInstanceServiceP, // unused
      defaultOkUserResolver,
      {} as unknown as ConnectorRegistryServiceP, // unused
      null as unknown as BudgetGate,
      null as unknown as UserService,
      null as unknown as RunsEnqueueService,
      null as unknown as RunsQueryService,
      null as unknown as RunsRerunService,
      null as unknown as RunsCancelService,
      null as unknown as RunInspectorService,
      fakeAssistUndoService(),
      fakeAssistCompaction(),
      nullOrgConfigRead,
      fakeOrgTitleService(),
      fakeUsageRecorder(),
      fakeCreditHeartbeat().asService,
      freeTurnLock,
    );
  });

  describe('greet', () => {
    it('creates conversation + greeting message on first call', async () => {
      const m = await svc.greet('org-1', 'flow-1', 'user-1');
      expect(m.role).toBe(AssistMessageRoleENUM.ASSISTANT);
      expect(m.blocks[0]).toEqual(expect.objectContaining({ kind: 'text' }));
      expect(events.find((e) => e.name === 'assist.conversation.created')).toBeTruthy();
      expect(events.find((e) => e.name === 'assist.message.created')).toBeTruthy();
    });

    it('throws ConflictException on second call when assistant message already exists', async () => {
      await svc.greet('org-1', 'flow-1', 'user-1');
      await expect(svc.greet('org-1', 'flow-1', 'user-1')).rejects.toThrow(ConflictException);
    });

    it('succeeds again after reset', async () => {
      await svc.greet('org-1', 'flow-1', 'user-1');
      await svc.reset('org-1', 'flow-1', 'user-1');
      await expect(svc.greet('org-1', 'flow-1', 'user-1')).resolves.toBeTruthy();
    });

    // ASMISC-3: getOrCreateActive (the gate for greet/sendUserMessage) must read
    // from the WRITER, not the read replica. Simulate replica lag: the read repo
    // never sees the active row, the writer does. The fix means the second caller
    // reuses the existing conversation (no duplicate create → no 23505) because
    // the pre-write existence check now hits the writer.
    it('getOrCreateActive reads from the writer so replica lag cannot duplicate-create (ASMISC-3)', async () => {
      const writerRepos = fakeRepoFactory();
      // Replica that ALWAYS reports no active conversation (worst-case lag).
      const laggyReadRepo = {
        findOne: () => Promise.resolve(undefined),
        find: () => Promise.resolve([]),
        save: writerRepos.conv.save,
      };
      const localEvents: Array<{ name: string; payload: unknown }> = [];
      const localEmitter = {
        emit: (name: string, payload: unknown) => {
          localEvents.push({ name, payload });
          return true;
        },
      };
      const svcSplit = new AssistService(
        writerRepos.conv as unknown as Repository<AssistConversation>, // convRepo (writer)
        laggyReadRepo as unknown as Repository<AssistConversation>, // convRepoRead (laggy replica)
        writerRepos.msg as unknown as Repository<AssistMessage>, // msgRepo (writer)
        writerRepos.msg as unknown as Repository<AssistMessage>, // msgRepoRead
        localEmitter as unknown as KFEventEmitterV2,
        {} as unknown as CostCalculatorService,
        {} as unknown as CanvasSummaryService,
        fakeFlowTemplateContext(),
        {} as unknown as AssistStreamService,
        fakeFlowsService(),
        fakeTemplatesService(),
        {} as unknown as SecretRefsServiceP,
        { listManifests: () => [] },
        {} as unknown as ComponentAIMetadataServiceP,
        {} as unknown as ConnectorInstanceServiceP,
        defaultOkUserResolver,
        {} as unknown as ConnectorRegistryServiceP,
        null as unknown as BudgetGate,
        null as unknown as UserService,
        null as unknown as RunsEnqueueService,
        null as unknown as RunsQueryService,
        null as unknown as RunsRerunService,
        null as unknown as RunsCancelService,
        null as unknown as RunInspectorService,
        fakeAssistUndoService(),
        fakeAssistCompaction(),
        nullOrgConfigRead,
        fakeOrgTitleService(),
        fakeUsageRecorder(),
        fakeCreditHeartbeat().asService,
        freeTurnLock,
      );

      // First greet creates the conversation.
      await svcSplit.greet('org-1', 'flow-1', 'user-1');
      const createdCount = localEvents.filter((e) => e.name === 'assist.conversation.created').length;
      expect(createdCount).toBe(1);
      expect(writerRepos.conversations.filter((c) => !c.archived)).toHaveLength(1);

      // A concurrent-style second greet: even though the read replica still
      // reports no active row (lag), getOrCreateActive consults the writer and
      // reuses the existing conversation → exactly ONE create event total, ONE
      // active row. (It then ConflictExceptions on the already-greeted check —
      // that is the duplicate-greeting guard, NOT a duplicate conversation.)
      await expect(svcSplit.greet('org-1', 'flow-1', 'user-1')).rejects.toThrow(ConflictException);
      expect(localEvents.filter((e) => e.name === 'assist.conversation.created')).toHaveLength(1);
      expect(writerRepos.conversations.filter((c) => !c.archived)).toHaveLength(1);
    });
  });

  describe('loadConversation', () => {
    it('auto-creates if missing', async () => {
      const c = await svc.loadConversation('org-1', 'flow-1', 'user-1');
      expect(c.flowId).toBe('flow-1');
      expect(c.messages).toEqual([]);
    });

    it('returns active (non-archived) conversation only', async () => {
      const a = await svc.loadConversation('org-1', 'flow-1', 'user-1');
      await svc.reset('org-1', 'flow-1', 'user-1');
      const b = await svc.loadConversation('org-1', 'flow-1', 'user-1');
      expect(b.id).not.toBe(a.id);
    });

    it('rejects with NotFoundException when flowsService.getById throws (cross-org / missing flow)', async () => {
      const notFound = new NotFoundException('flow not found');
      const rejectingFlows = fakeFlowsServiceThatThrows(notFound);
      const svcWithReject = new AssistService(
        repos.conv as unknown as Repository<AssistConversation>,
        repos.conv as unknown as Repository<AssistConversation>,
        repos.msg as unknown as Repository<AssistMessage>,
        repos.msg as unknown as Repository<AssistMessage>,
        eventEmitter as unknown as KFEventEmitterV2,
        {} as unknown as CostCalculatorService,
        {} as unknown as CanvasSummaryService,
        fakeFlowTemplateContext(),
        {} as unknown as AssistStreamService,
        rejectingFlows,
        fakeTemplatesService(),
        {} as unknown as SecretRefsServiceP,
        { listManifests: () => [] },
        {} as unknown as ComponentAIMetadataServiceP,
        {} as unknown as ConnectorInstanceServiceP,
        {} as unknown as AssistUserConfigService,
        {} as unknown as ConnectorRegistryServiceP,
        null as unknown as BudgetGate,
        null as unknown as UserService,
        null as unknown as RunsEnqueueService,
        null as unknown as RunsQueryService,
        null as unknown as RunsRerunService,
        null as unknown as RunsCancelService,
        null as unknown as RunInspectorService,
        fakeAssistUndoService(),
        fakeAssistCompaction(),
        nullOrgConfigRead,
        fakeOrgTitleService(),
        fakeUsageRecorder(),
        fakeCreditHeartbeat().asService,
        freeTurnLock,
      );
      await expect(svcWithReject.loadConversation('org-a', 'flow-belongs-to-org-b', 'user-1')).rejects.toThrow(NotFoundException);
    });

    it('does NOT create a conversation row when flowsService.getById rejects', async () => {
      const notFound = new NotFoundException('flow not found');
      const rejectingFlows = fakeFlowsServiceThatThrows(notFound);
      const localRepos = fakeRepoFactory();
      const svcWithReject = new AssistService(
        localRepos.conv as unknown as Repository<AssistConversation>,
        localRepos.conv as unknown as Repository<AssistConversation>,
        localRepos.msg as unknown as Repository<AssistMessage>,
        localRepos.msg as unknown as Repository<AssistMessage>,
        eventEmitter as unknown as KFEventEmitterV2,
        {} as unknown as CostCalculatorService,
        {} as unknown as CanvasSummaryService,
        fakeFlowTemplateContext(),
        {} as unknown as AssistStreamService,
        rejectingFlows,
        fakeTemplatesService(),
        {} as unknown as SecretRefsServiceP,
        { listManifests: () => [] },
        {} as unknown as ComponentAIMetadataServiceP,
        {} as unknown as ConnectorInstanceServiceP,
        {} as unknown as AssistUserConfigService,
        {} as unknown as ConnectorRegistryServiceP,
        null as unknown as BudgetGate,
        null as unknown as UserService,
        null as unknown as RunsEnqueueService,
        null as unknown as RunsQueryService,
        null as unknown as RunsRerunService,
        null as unknown as RunsCancelService,
        null as unknown as RunInspectorService,
        fakeAssistUndoService(),
        fakeAssistCompaction(),
        nullOrgConfigRead,
        fakeOrgTitleService(),
        fakeUsageRecorder(),
        fakeCreditHeartbeat().asService,
        freeTurnLock,
      );
      await expect(svcWithReject.loadConversation('org-a', 'flow-x', 'user-1')).rejects.toThrow(NotFoundException);
      expect(localRepos.conversations).toHaveLength(0);
    });
  });

  describe('reset', () => {
    it('succeeds even when no conversation exists for the flow', async () => {
      const fresh = await svc.reset('org-1', 'flow-nonexistent', 'user-1');
      expect(fresh.flowId).toBe('flow-nonexistent');
      expect(fresh.archived).toBe(false);
    });

    it('rejects with NotFoundException when flowsService.getById throws (cross-org / missing flow)', async () => {
      const notFound = new NotFoundException('flow not found');
      const rejectingFlows = fakeFlowsServiceThatThrows(notFound);
      const svcWithReject = new AssistService(
        repos.conv as unknown as Repository<AssistConversation>,
        repos.conv as unknown as Repository<AssistConversation>,
        repos.msg as unknown as Repository<AssistMessage>,
        repos.msg as unknown as Repository<AssistMessage>,
        eventEmitter as unknown as KFEventEmitterV2,
        {} as unknown as CostCalculatorService,
        {} as unknown as CanvasSummaryService,
        fakeFlowTemplateContext(),
        {} as unknown as AssistStreamService,
        rejectingFlows,
        fakeTemplatesService(),
        {} as unknown as SecretRefsServiceP,
        { listManifests: () => [] },
        {} as unknown as ComponentAIMetadataServiceP,
        {} as unknown as ConnectorInstanceServiceP,
        {} as unknown as AssistUserConfigService,
        {} as unknown as ConnectorRegistryServiceP,
        null as unknown as BudgetGate,
        null as unknown as UserService,
        null as unknown as RunsEnqueueService,
        null as unknown as RunsQueryService,
        null as unknown as RunsRerunService,
        null as unknown as RunsCancelService,
        null as unknown as RunInspectorService,
        fakeAssistUndoService(),
        fakeAssistCompaction(),
        nullOrgConfigRead,
        fakeOrgTitleService(),
        fakeUsageRecorder(),
        fakeCreditHeartbeat().asService,
        freeTurnLock,
      );
      await expect(svcWithReject.reset('org-a', 'flow-belongs-to-org-b', 'user-1')).rejects.toThrow(NotFoundException);
    });

    it('does NOT create a conversation row when flowsService.getById rejects on reset', async () => {
      const notFound = new NotFoundException('flow not found');
      const rejectingFlows = fakeFlowsServiceThatThrows(notFound);
      const localRepos = fakeRepoFactory();
      const svcWithReject = new AssistService(
        localRepos.conv as unknown as Repository<AssistConversation>,
        localRepos.conv as unknown as Repository<AssistConversation>,
        localRepos.msg as unknown as Repository<AssistMessage>,
        localRepos.msg as unknown as Repository<AssistMessage>,
        eventEmitter as unknown as KFEventEmitterV2,
        {} as unknown as CostCalculatorService,
        {} as unknown as CanvasSummaryService,
        fakeFlowTemplateContext(),
        {} as unknown as AssistStreamService,
        rejectingFlows,
        fakeTemplatesService(),
        {} as unknown as SecretRefsServiceP,
        { listManifests: () => [] },
        {} as unknown as ComponentAIMetadataServiceP,
        {} as unknown as ConnectorInstanceServiceP,
        {} as unknown as AssistUserConfigService,
        {} as unknown as ConnectorRegistryServiceP,
        null as unknown as BudgetGate,
        null as unknown as UserService,
        null as unknown as RunsEnqueueService,
        null as unknown as RunsQueryService,
        null as unknown as RunsRerunService,
        null as unknown as RunsCancelService,
        null as unknown as RunInspectorService,
        fakeAssistUndoService(),
        fakeAssistCompaction(),
        nullOrgConfigRead,
        fakeOrgTitleService(),
        fakeUsageRecorder(),
        fakeCreditHeartbeat().asService,
        freeTurnLock,
      );
      await expect(svcWithReject.reset('org-a', 'flow-x', 'user-1')).rejects.toThrow(NotFoundException);
      expect(localRepos.conversations).toHaveLength(0);
    });
  });
});

// ─── sendUserMessage dispatch loop tests ─────────────────────────────────────

function asyncIterable<T>(items: T[]): AsyncIterable<T> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const i of items) {
        await Promise.resolve();
        yield i;
      }
    },
  };
}

// Simulates a client disconnecting mid-stream: optionally yields some events,
// then calls sink.close() (which sendUserMessage has wrapped to fire its
// AbortController) and throws like the Anthropic SDK does on abort.
function abortingStream(sink: { close: () => void }, preYield?: unknown): AsyncIterable<unknown> {
  return {
    async *[Symbol.asyncIterator]() {
      if (preYield !== undefined) {
        await Promise.resolve();
        yield preYield;
      }
      await Promise.resolve();
      sink.close();
      const e = new Error('Request was aborted.');
      e.name = 'AbortError';
      throw e;
    },
  };
}

/**
 * Simulates a provider that goes SILENT without closing: it yields whatever is
 * passed, then waits forever. Only the abort signal the service hands the
 * provider can wake it — which is the whole point, since an iterator suspended
 * on a promise nobody will settle is exactly the hang the idle watchdog breaks.
 */
function stallingStream(preYield?: unknown): (...args: unknown[]) => AsyncIterable<unknown> {
  return (...args: unknown[]) => ({
    async *[Symbol.asyncIterator]() {
      if (preYield !== undefined) {
        await Promise.resolve();
        yield preYield;
      }
      // The provider passes the composed AbortSignal in the SDK options bag —
      // the only thing that can wake this iterator.
      const signal = (args[1] as { signal: AbortSignal }).signal;
      await new Promise((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            const e = new Error('Request was aborted.');
            e.name = 'AbortError';
            reject(e);
          },
          { once: true },
        );
      });
    },
  });
}

describe('AssistService — sendUserMessage', () => {
  let svc: AssistServiceType;
  let repos: ReturnType<typeof fakeRepoFactory>;
  let assistUndoMock: AssistUndoService;
  let assistCompactionMock: AssistCompactionService;
  const events: Array<{ name: string; payload: unknown }> = [];
  const eventEmitter = {
    emit: (name: string, payload: unknown) => {
      events.push({ name, payload });
      return true;
    },
  };
  const anthropicMock: {
    streamCalls: unknown[];
    messages: { stream: jest.Mock<unknown, [{ messages: unknown[]; model?: string }]> };
  } = {
    streamCalls: [],
    messages: { stream: jest.fn() as jest.Mock<unknown, [{ messages: unknown[]; model?: string }]> },
  };

  function fakeSink() {
    const sinkEvents: Array<{ type: string; [k: string]: unknown }> = [];
    return {
      events: sinkEvents,
      emit: (e: { type: string; [k: string]: unknown }) => sinkEvents.push(e),
      close: jest.fn(),
    };
  }

  beforeEach(() => {
    repos = fakeRepoFactory();
    events.length = 0;
    anthropicMock.streamCalls = [];
    anthropicMock.messages.stream = jest.fn() as jest.Mock<unknown, [{ messages: unknown[]; model?: string }]>;

    // Update msg.save so that updates (matching id) replace the existing row
    // — needed so finalizeAssistantMessage's update() persists. The default
    // factory always inserts a fresh row.
    const msg = repos.msg as unknown as {
      save: (row: Partial<{ id: string; blocks: unknown[]; inputTokens: number | null; outputTokens: number | null; costUsd: string | null; modelId: string | null }>) => Promise<unknown>;
      update: (where: { id: string }, partial: Record<string, unknown>) => Promise<unknown>;
      delete: (where: { id: string }) => Promise<unknown>;
    };
    msg.update = (where, partial) => {
      const row = repos.messages.find((m) => m.id === where.id);
      if (row) Object.assign(row, partial);
      return Promise.resolve({ affected: row ? 1 : 0 });
    };
    // Used by the client-disconnect path to drop an empty placeholder row.
    msg.delete = (where) => {
      const idx = repos.messages.findIndex((m) => m.id === where.id);
      if (idx >= 0) repos.messages.splice(idx, 1);
      return Promise.resolve({ affected: idx >= 0 ? 1 : 0 });
    };

    const failOpenBudgetGate = {
      reserve: jest.fn().mockResolvedValue({ reservationId: null, warningTriggered: false }),
      release: jest.fn().mockResolvedValue(undefined),
      assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
      // Every turn now reserves regardless of funding source (bryced ruling
      // 2026-08-06) — these generic helper mocks don't exercise the credit
      // gate itself, so a fail-open null-id response keeps them on the same
      // "proceeds normally, falls back to the read-only check" path they took
      // before the hoist.
      reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: null }),
      releaseCredits: jest.fn().mockResolvedValue(undefined),
    } as unknown as BudgetGate;
    assistUndoMock = fakeAssistUndoService();
    assistCompactionMock = fakeAssistCompaction();
    svc = new AssistService(
      repos.conv as unknown as Repository<AssistConversation>,
      repos.conv as unknown as Repository<AssistConversation>,
      repos.msg as unknown as Repository<AssistMessage>,
      repos.msg as unknown as Repository<AssistMessage>,
      eventEmitter as unknown as KFEventEmitterV2,
      new CostCalculatorService(makeCache()),
      new CanvasSummaryService(),
      fakeFlowTemplateContext(),
      new AssistStreamService(),
      fakeFlowsService(),
      fakeTemplatesService(),
      {} as unknown as SecretRefsServiceP,
      { listManifests: () => [] },
      {} as unknown as ComponentAIMetadataServiceP,
      {} as unknown as ConnectorInstanceServiceP,
      defaultOkUserResolver,
      {} as unknown as ConnectorRegistryServiceP,
      failOpenBudgetGate,
      fakeUserService(AUTHORIZED_ASSIST_PERMS), // per-turn perm snapshot for an authorized assist user (see AUTHORIZED_ASSIST_PERMS)
      null as unknown as RunsEnqueueService,
      null as unknown as RunsQueryService,
      null as unknown as RunsRerunService,
      null as unknown as RunsCancelService,
      null as unknown as RunInspectorService,
      assistUndoMock,
      assistCompactionMock,
      nullOrgConfigRead,
      fakeOrgTitleService(),
      fakeUsageRecorder(),
      fakeCreditHeartbeat().asService,
      freeTurnLock,
    );
    // Stub buildClient so tests control the Anthropic SDK mock without network.
    spyBuildClient(svc, anthropicMock);
  });

  it('runs a simple user message through to a final assistant text', async () => {
    anthropicMock.messages.stream.mockReturnValueOnce(
      asyncIterable([
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi there!' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 100, output_tokens: 5, cache_creation_input_tokens: 12, cache_read_input_tokens: 80 } },
      ]),
    );
    const sink = fakeSink();
    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, sink);
    // svc-083-01: the audit says whose turn it was
    const audited = events.filter((e) => e.name.startsWith('assist.message.'));
    expect(audited.map((e) => e.name)).toEqual(['assist.message.created', 'assist.message.created', 'assist.message.completed']);
    for (const { payload } of audited) expect(payload).toMatchObject({ actorUserId: 'user-1' });
    expect(sink.events.find((e) => e.type === 'text-delta')).toBeTruthy();
    const usageEvent = sink.events.find((e) => e.type === 'usage');
    expect(usageEvent).toBeTruthy();
    expect(usageEvent).toMatchObject({ type: 'usage', inputTokens: 100, outputTokens: 5, cacheCreationTokens: 12, cacheReadTokens: 80 });
    const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    expect(assistantMsg).toMatchObject({ inputTokens: 100, outputTokens: 5, cacheCreationTokens: 12, cacheReadTokens: 80 });
    expect(sink.events.at(-1)?.type).toBe('done');
    // T3: maybeCompact is called exactly once on the normal success path.
    const maybeCompact = assistCompactionMock.maybeCompact as jest.Mock;
    expect(maybeCompact).toHaveBeenCalledTimes(1);
  });

  // The model can stop for a reason that is not "I am done". Its answer is then
  // cut off, withheld or malformed, and nothing it asked for may run.
  describe('a response that did not end normally', () => {
    const categoriesCall = (id: string) => [
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id, name: AssistToolNameENUM.LIST_CATEGORIES, input: {} } },
      { type: 'content_block_stop', index: 1 },
    ];
    const end = (stop_reason: string) => ({ type: 'message_delta', delta: { stop_reason }, usage: { input_tokens: 100, output_tokens: 7 } });
    const text = (t: string) => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } });
    const assistantRow = () => repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT)!;

    it.each([
      ['max_tokens', 'llm_max_tokens'],
      ['refusal', 'llm_refusal'],
      ['schema_enforcement_failed', 'llm_schema_enforcement_failed'],
    ])('%s: runs no tool, tells the user, records usage and closes the turn', async (stopReason, code) => {
      anthropicMock.messages.stream.mockReturnValueOnce(asyncIterable([text('Let me '), ...categoriesCall('tu-1'), end(stopReason)]));
      const sink = fakeSink();
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, sink);

      expect(anthropicMock.messages.stream).toHaveBeenCalledTimes(1);
      expect(sink.events.some((e) => e.type === 'tool-call' || e.type === 'tool-result')).toBe(false);
      expect(sink.events.find((e) => e.type === 'error')).toMatchObject({ code });
      expect(sink.events.at(-1)?.type).toBe('done');
      expect(assistantRow()).toMatchObject({ inputTokens: 100, outputTokens: 7 });
      expect((assistantRow().blocks as Array<{ kind: string }>).at(-1)).toMatchObject({ kind: 'error', code });
    });

    it('keeps the text of a cut-off answer but not of a refused one', async () => {
      const kinds: string[][] = [];
      for (const stopReason of ['max_tokens', 'refusal']) {
        repos.messages.length = 0;
        anthropicMock.messages.stream.mockReturnValueOnce(asyncIterable([text('partial'), end(stopReason)]));
        await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, fakeSink());
        kinds.push((assistantRow().blocks as Array<{ kind: string }>).map((b) => b.kind));
      }
      expect(kinds).toEqual([['text', 'error'], ['error']]);
    });
  });

  it('sends the model its own reasoning back within the turn, and neither stores nor streams it', async () => {
    anthropicMock.messages.stream
      .mockReturnValueOnce(
        asyncIterable([
          { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-secret' } },
          { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu-1', name: AssistToolNameENUM.LIST_CATEGORIES, input: {} } },
          { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 1, output_tokens: 1 } },
        ]),
      )
      .mockReturnValueOnce(
        asyncIterable([
          { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Done.' } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 1, output_tokens: 1 } },
        ]),
      );
    const sink = fakeSink();
    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, sink);

    const [first, second] = (anthropicMock.messages.stream.mock.calls as unknown as Array<[{ max_tokens: number; output_config: unknown; messages: Array<{ role: string; content: unknown[] }> }]>).map((c) => c[0]);
    expect(first).toMatchObject({ max_tokens: 25_000, output_config: { effort: 'medium' } });
    expect(second.messages.at(-2)).toEqual({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '', signature: 'sig-secret' },
        { type: 'tool_use', id: 'tu-1', name: AssistToolNameENUM.LIST_CATEGORIES, input: {} },
      ],
    });
    expect(JSON.stringify(repos.messages)).not.toContain('sig-secret');
    expect(JSON.stringify(sink.events)).not.toContain('sig-secret');
  });

  it('does not mistake a model that is thinking for a stalled stream', async () => {
    jest.useFakeTimers();
    try {
      const gap = Math.floor(STREAM_IDLE_TIMEOUT_MS * 0.75);
      const wait = () => new Promise<void>((r) => setTimeout(r, gap));
      anthropicMock.messages.stream.mockReturnValueOnce({
        async *[Symbol.asyncIterator]() {
          for (let i = 0; i < 3; i++) {
            await wait();
            yield { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '' } };
          }
          yield { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'ok' } };
          yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 1, output_tokens: 1 } };
        },
      });
      const sink = fakeSink();
      const turn = svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, sink);
      await jest.advanceTimersByTimeAsync(gap * 3 + 10);
      await turn;
      expect(sink.events.at(-1)?.type).toBe('done');
    } finally {
      jest.useRealTimers();
    }
  });

  // T2: undo snapshot captured on every normal-completion turn (the no-mutation
  // case is a no-op inside captureIfChanged, but the call itself always fires).
  it('T2: captureIfChanged called once on the normal-completion path', async () => {
    anthropicMock.messages.stream.mockReturnValueOnce(
      asyncIterable([
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Done!' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 3 } },
      ]),
    );
    const sink = fakeSink();
    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'add a node' }, sink);
    expect(sink.events.at(-1)?.type).toBe('done');
    // captureIfChanged is called exactly once after the normal-completion persistWorkingFlow.
    const captureIfChanged = assistUndoMock.captureIfChanged as jest.Mock;
    expect(captureIfChanged).toHaveBeenCalledTimes(1);
    expect(captureIfChanged).toHaveBeenCalledWith(
      'org-1',
      'flow-1',
      expect.any(String), // conv.id
      expect.any(String), // assistantMsg.id
      expect.anything(), // preTurnGraph
      expect.anything(), // workingFlowData (post-turn graph)
    );
  });

  it('on mid-stream client disconnect, finalizes the placeholder with the partial text (no orphaned empty row)', async () => {
    const sink = fakeSink();
    anthropicMock.messages.stream.mockReturnValueOnce(abortingStream(sink, { type: 'content_block_delta', delta: { type: 'text_delta', text: 'partial answer' } }));
    // The abort is swallowed — the client is gone, nothing to surface.
    await expect(svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, sink)).resolves.toBeUndefined();
    const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    expect(assistantMsg).toBeDefined();
    // The placeholder is finalized with the partial text rather than left empty.
    expect(assistantMsg?.blocks).toEqual([{ kind: 'text', text: 'partial answer' }]);
  });

  it('on client disconnect before any content, deletes the empty placeholder (no orphaned row)', async () => {
    const sink = fakeSink();
    anthropicMock.messages.stream.mockReturnValueOnce(abortingStream(sink));
    await expect(svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, sink)).resolves.toBeUndefined();
    const assistantMsgs = repos.messages.filter((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    expect(assistantMsgs).toHaveLength(0);
  });

  /**
   * RES-SVC-15. The two tests above cover an abort that lands WHILE a stream is
   * open — the stream itself rejects and the catch handles it. This covers the
   * gap between iterations: the client goes away after a tool-call iteration
   * finishes cleanly, so nothing is in flight to observe the abort. Without the
   * top-of-loop re-check the loop opens a second provider stream and only
   * notices once THAT one rejects — a whole wasted vendor call per turn, and the
   * same blind spot the per-turn wall-clock budget relies on this check to close.
   */
  it('does NOT open another provider stream when the turn was aborted between dispatch iterations', async () => {
    const sink = fakeSink();
    anthropicMock.messages.stream
      // Iteration 1: a tool call, then a CLEAN end of stream — and the client
      // disconnects right as it closes, so no in-flight call ever rejects.
      .mockReturnValueOnce({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu-gap', name: AssistToolNameENUM.LIST_CATEGORIES, input: {} } };
          yield { type: 'content_block_stop', index: 0 };
          yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } };
          sink.close();
        },
      })
      // Iteration 2 must never be reached. If the guard regresses, this stream
      // is consumed and the call count below goes to 2.
      .mockReturnValueOnce(
        asyncIterable([
          { type: 'content_block_delta', delta: { type: 'text_delta', text: 'should never run' } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 1, output_tokens: 1 } },
        ]),
      );

    await expect(svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, sink)).resolves.toBeUndefined();

    expect(anthropicMock.messages.stream).toHaveBeenCalledTimes(1);
  });

  it('ends a turn whose time is up, and stores what it has (svc-012-08)', async () => {
    const budget = new AbortController();
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => (ms === TURN_BUDGET_MS ? budget.signal : new AbortController().signal));
    try {
      const sink = fakeSink();
      anthropicMock.messages.stream.mockReturnValueOnce({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu-late', name: AssistToolNameENUM.LIST_CATEGORIES, input: {} } };
          yield { type: 'content_block_stop', index: 0 };
          yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } };
          budget.abort();
        },
      });
      await expect(svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, sink)).rejects.toThrow(/wall-clock budget/);
      expect(anthropicMock.messages.stream).toHaveBeenCalledTimes(1);
      const stored = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
      expect(stored?.blocks).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'tool-result', callId: 'tu-late' }), expect.objectContaining({ kind: 'error' })]));
    } finally {
      timeout.mockRestore();
    }
  });

  describe('what a tool is given (svc-926-07)', () => {
    const SHEET = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms';
    const call = (id: string, name: AssistToolNameENUM, input: unknown) =>
      asyncIterable([
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input } },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 10, output_tokens: 5 } },
      ]);
    const done = () =>
      asyncIterable([
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Done.' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 1, output_tokens: 1 } },
      ]);

    it.each(['test', 'prod'])('run_flow can save the edits of the turn, also after a confirmation (%s)', async (mode) => {
      const updateData = jest.fn().mockResolvedValue({ flowVersionId: 'v2', triggerSecrets: [] });
      const parts = svc as unknown as { flowsService: { updateData: unknown }; userService: UserService };
      parts.flowsService.updateData = updateData;
      parts.userService = fakeUserService([{ organizationId: 'org-1', permissions: [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_EXECUTE] }]);
      const savedDuringTheTool: unknown[][] = [];
      const run = jest
        .spyOn(
          realAssistTools.find((t) => t.name === AssistToolNameENUM.RUN_FLOW)!,
          'handler',
        )
        .mockImplementation(async (_args, ctx) => {
          ctx.workingFlowData!.nodes.push({ id: 'new', type: 'component', position: { x: 0, y: 0 }, data: {} });
          await ctx.saveWorkingFlow!();
          savedDuringTheTool.push(...(updateData.mock.calls as unknown[][]));
          return { flowRunId: 'r1', status: 'QUEUED' };
        });
      try {
        anthropicMock.messages.stream.mockReturnValueOnce(call('tu-run', AssistToolNameENUM.RUN_FLOW, { mode })).mockReturnValueOnce(done());
        await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'run it' }, fakeSink());
        if (mode === 'prod') {
          expect(run).not.toHaveBeenCalled();
          await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { formSubmission: { callId: 'tu-run', values: { __confirmation: true, confirmed: true } as never } }, fakeSink());
        }
      } finally {
        run.mockRestore();
      }
      const withNode = expect.objectContaining({ nodes: [expect.objectContaining({ id: 'new' })] }) as unknown;
      expect(savedDuringTheTool).toContainEqual(['org-1', 'flow-1', withNode, 'user-1', noTakeover, 'v1']);
    });

    it('publish_flow sends new trigger secrets to the person, not to the model (svc-929-04)', async () => {
      const node = { id: 'wh1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'adp.adp_trigger' } };
      const order: string[] = [];
      Object.assign(svc as unknown as { flowsService: object; userService: UserService }, {
        flowsService: {
          getById: () => Promise.resolve({ id: 'flow-1', flowVersionId: 'v1', data: { nodes: [node], edges: [] } }),
          graphsSavedSince: () => Promise.resolve([]),
          graphOfVersion: () => Promise.resolve(null),
          currentVersion: () => Promise.resolve(null),
          updateData: (...args: unknown[]) => {
            order.push('save');
            expect(args[4]).toBe(noTakeover);
            return Promise.resolve({ flowVersionId: 'v2', triggerSecrets: [{ vertexId: 'wh1', signingSecret: 'plain-sig' }] });
          },
          publish: () => {
            order.push('publish');
            return Promise.resolve({ publishedVersionId: 'v1', publishedVersionNumber: 1, publishedAt: new Date() });
          },
        },
        userService: fakeUserService([{ organizationId: 'org-1', permissions: [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_PUBLISH] }]),
      });
      anthropicMock.messages.stream.mockReturnValueOnce(call('tu-pub', AssistToolNameENUM.PUBLISH_FLOW, {})).mockReturnValueOnce(done());
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'publish' }, fakeSink());
      order.length = 0; // the save when the turn paused for the confirmation
      const sink = fakeSink();
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { formSubmission: { callId: 'tu-pub', values: { __confirmation: true, confirmed: true } as never } }, sink);

      expect(order).toEqual(['save', 'publish']);
      expect(sink.events.filter((e) => e.type === 'trigger-secret')).toEqual([expect.objectContaining({ vertexId: 'wh1', componentId: 'adp.adp_trigger', signingSecret: 'plain-sig' })]);
      expect(JSON.stringify(sink.events.filter((e) => e.type !== 'trigger-secret'))).not.toContain('plain-sig');
      expect(JSON.stringify(repos.messages)).toContain('trigger-secret-delivered');
      expect(JSON.stringify(repos.messages)).not.toContain('plain-sig');
      expect(JSON.stringify(anthropicMock.messages.stream.mock.calls)).not.toContain('plain-sig');
    });

    it('the model reads the canvas without the credentials in it (runner-202-01)', async () => {
      const node = { id: 'v1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'generic.webhook_trigger', apiKey: 'mytoken1', projectKey: 'PROJ' } };
      Object.assign(svc as unknown as { flowsService: object; componentsService: object }, {
        flowsService: { getById: () => Promise.resolve({ id: 'flow-1', flowVersionId: 'v1', data: { nodes: [node], edges: [] } }), updateData: () => Promise.resolve({ flowVersionId: 'v2', triggerSecrets: [] }) },
        componentsService: { listManifests: () => [{ componentId: 'generic.webhook_trigger', name: 'x', inputs: ['apiKey', 'projectKey'].map((name) => ({ name, type: InputTypeENUM.STRING })), outputs: [] }] },
      });
      anthropicMock.messages.stream.mockReturnValueOnce(done());
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hello' }, fakeSink());
      const asked = JSON.stringify(anthropicMock.messages.stream.mock.calls);
      expect(asked).toContain('PROJ');
      expect(asked).not.toContain('mytoken1');
    });

    it('its arguments are shown and kept as they are, without the secrets, by the input that they are for', async () => {
      const node = { id: 'v1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'google.gsheets_get_values' } };
      Object.assign(svc as unknown as { flowsService: object; componentsService: object }, {
        flowsService: { getById: () => Promise.resolve({ id: 'flow-1', flowVersionId: 'v1', data: { nodes: [node], edges: [] } }), updateData: () => Promise.resolve({ flowVersionId: 'v2', triggerSecrets: [] }) },
        componentsService: { listManifests: () => [{ componentId: 'google.gsheets_get_values', name: 'x', inputs: [{ name: 'spreadsheetId', type: InputTypeENUM.STRING }], outputs: [] }] },
      });
      const set = (value: string) => ({ vertexId: 'v1', fieldName: 'spreadsheetId', value });
      const token = `xoxb-${'1234567890'}-abcdefghijklmnop`;
      anthropicMock.messages.stream
        .mockReturnValueOnce(call('tu-1', AssistToolNameENUM.SET_FIELD_VALUE, set(SHEET)))
        .mockReturnValueOnce(call('tu-2', AssistToolNameENUM.SET_FIELD_VALUE, set(token)))
        .mockReturnValueOnce(done());
      const sink = fakeSink();
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'use this sheet' }, sink);
      const saved = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT)?.blocks as Array<Record<string, unknown>>;
      for (const calls of [saved.filter((b) => b['kind'] === 'tool-call'), sink.events.filter((e) => e.type === 'tool-call')]) {
        expect(calls.map((c) => c['args'])).toEqual([set(SHEET), set('[REDACTED]')]);
      }
    });
  });

  it('Stop lets the tool that is running finish, and does not start the next one', async () => {
    const sink = fakeSink();
    const tool = (name: AssistToolNameENUM) => realAssistTools.find((t) => t.name === name)!;
    let finished = false;
    const first = jest.spyOn(tool(AssistToolNameENUM.LIST_CATEGORIES), 'handler').mockImplementation(async () => {
      sink.close();
      await Promise.resolve();
      finished = true;
      return { categories: [] };
    });
    const second = jest.spyOn(tool(AssistToolNameENUM.SEARCH_COMPONENTS), 'handler');
    try {
      anthropicMock.messages.stream.mockReturnValueOnce(
        asyncIterable([
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu-1', name: AssistToolNameENUM.LIST_CATEGORIES, input: {} } },
          { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu-2', name: AssistToolNameENUM.SEARCH_COMPONENTS, input: {} } },
          { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 10, output_tokens: 5 } },
        ]),
      );
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, sink);
      expect(second).not.toHaveBeenCalled();
    } finally {
      first.mockRestore();
      second.mockRestore();
    }

    expect(finished).toBe(true);
    expect(anthropicMock.messages.stream).toHaveBeenCalledTimes(1);
    const saved = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT)?.blocks as Array<Record<string, unknown>>;
    expect(saved.filter((b) => b['kind'] === 'tool-result')).toEqual([
      expect.objectContaining({ callId: 'tu-1' }),
      { kind: 'tool-result', callId: 'tu-2', result: { error: { code: 'turn_stopped', message: expect.stringContaining('was not run') as string } }, isError: true },
    ]);
  });

  /**
   * RW-SVC. TURN_BUDGET_MS bounds a turn that is PROGRESSING. A provider that
   * stalls without closing leaves the `for await` suspended with no wakeup, so
   * the dispatch loop hangs, the assistant row stays a placeholder, and the
   * browser holds a stream that never ends.
   */
  it('breaks a stalled provider stream with the idle watchdog instead of hanging the turn', async () => {
    jest.useFakeTimers();
    try {
      const sink = fakeSink();
      anthropicMock.messages.stream.mockImplementationOnce(stallingStream({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'thinking' } }));

      const turn = svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, sink);
      const settled = turn.then(
        () => 'resolved',
        (e: unknown) => e,
      );

      // Open the stream and let its one event land; the watchdog re-arms on it.
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS + 1);

      const outcome = await settled;
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toMatch(/stalled/i);
      // Carries the client-safe code the controllers allowlist, so the browser
      // is told the model stopped responding rather than a bare dispatch_error.
      expect((outcome as { code?: string }).code).toBe(ASSIST_STREAM_STALLED_CODE);
    } finally {
      jest.useRealTimers();
    }
  });

  it('the idle gap is shorter than the whole-turn budget', () => {
    // A gap longer than the budget could never fire — the turn would already be
    // over — which would make the watchdog dead code rather than a bound.
    expect(Number.isFinite(STREAM_IDLE_TIMEOUT_MS)).toBe(true);
    expect(STREAM_IDLE_TIMEOUT_MS).toBeGreaterThan(0);
    expect(STREAM_IDLE_TIMEOUT_MS).toBeLessThan(TURN_BUDGET_MS);
  });

  it('carries a finite, positive per-turn wall-clock budget', () => {
    // The budget is what bounds a turn in TIME; MAX_DISPATCH_LOOPS only bounds
    // it in iterations. A zero or non-finite value would silently restore the
    // unbounded behaviour.
    expect(Number.isFinite(TURN_BUDGET_MS)).toBe(true);
    expect(TURN_BUDGET_MS).toBeGreaterThan(0);
    expect(TURN_BUDGET_MS).toBe(10 * 60_000);
  });

  // SVC-SEC-136: the dispatch loop redacts tool-call args + tool results, but the model's
  // OWN free-text echo (it can restate a secret it read from a raw tool result) had no
  // backstop and was persisted verbatim. finalizeAssistantMessage now scrubs secret-shaped
  // substrings out of every text block before the durable write.
  it('SVC-SEC-136: scrubs a secret the model echoes in its final text before persisting', async () => {
    const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890';
    anthropicMock.messages.stream.mockReturnValueOnce(
      asyncIterable([
        { type: 'content_block_delta', delta: { type: 'text_delta', text: `The token is ${secret} keep it safe. Send it as X-Api-Key: hunter2-Zq to postgres://ann:hunter2pw@db.invalid/x. See step 4f2d8c1e9b7a6053d2e1f0a9b8c7d6e5f4a3b2c1.` } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } },
      ]),
    );
    const sink = fakeSink();
    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'what is the token' }, sink);
    const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    const textBlock = (assistantMsg?.blocks as Array<{ kind: string; text?: string }>).find((b) => b.kind === 'text');
    expect(textBlock?.text).not.toContain(secret);
    expect(textBlock?.text).toContain('[REDACTED]');
    // Surrounding prose is preserved — only the secret core is scrubbed.
    expect(textBlock?.text).toContain('The token is');
    expect(textBlock?.text).toContain('keep it safe. Send it as X-Api-Key:');
    // Also what only its name or its place gives away (svc-1017-02).
    expect(textBlock?.text).not.toContain('hunter2');
    expect(textBlock?.text).toContain('See step 4f2d8c1e9b7a6053d2e1f0a9b8c7d6e5f4a3b2c1.');
    expect(JSON.stringify(assistantMsg?.blocks)).not.toContain(secret);
  });

  it('assembles tool_use input from input_json_delta when content_block_start input is empty', async () => {
    // Real Anthropic streams: content_block_start carries `input: {}` for tool_use;
    // the actual JSON body arrives via input_json_delta events. Reproducer for the
    // bug where the dispatcher was reading the empty seed and the model looped
    // re-calling get_component_schema with `{}` until MAX_DISPATCH_LOOPS hit.
    const fields = [{ name: 'apiKey', label: 'API Key', kind: 'secret', required: true }];
    const fullJson = JSON.stringify({ fields });
    const half = Math.floor(fullJson.length / 2);
    anthropicMock.messages.stream.mockReturnValueOnce(
      asyncIterable([
        {
          type: 'content_block_start',
          index: 0,
          content_block: {
            type: 'tool_use',
            id: 'tu-streamed',
            name: AssistToolNameENUM.REQUEST_USER_INPUT,
            input: {},
          },
        },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: fullJson.slice(0, half) } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: fullJson.slice(half) } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 40 } },
      ]),
    );
    const sink = fakeSink();
    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'connect' }, sink);
    const formPrompt = sink.events.find((e) => e.type === 'form-prompt') as { form: { fields: unknown[] } } | undefined;
    expect(formPrompt).toBeTruthy();
    expect(formPrompt!.form.fields).toEqual(fields);
  });

  /** A turn that changes the flow before it asks. */
  const OLD_STEP = { id: '01890a5d-ac96-774b-bcce-b302099a8057', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'x' } };
  const removesOldStep = { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu-remove', name: AssistToolNameENUM.REMOVE_NODE, input: { vertexId: OLD_STEP.id } } };

  it('persists workingFlowData BEFORE suspending on request_user_input', async () => {
    // Regression for the connector-build bug: if the model adds a node and
    // then requests user input, the suspend path was returning without
    // persisting. The resumed turn would reload flow.data, lose the added
    // node, and every set_field_value targeting it would silently no-op.
    anthropicMock.messages.stream.mockReturnValueOnce(
      asyncIterable([
        removesOldStep,
        {
          type: 'content_block_start',
          content_block: {
            type: 'tool_use',
            id: 'tu-1',
            name: AssistToolNameENUM.REQUEST_USER_INPUT,
            input: { fields: [{ name: 'apiKey', label: 'API Key', kind: 'secret', required: true }] },
          },
        },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
      ]),
    );
    const flowsService = {
      getById: (_orgId: string, flowId: string) => Promise.resolve({ id: flowId, flowVersionId: 'v1', data: { nodes: [OLD_STEP], edges: [] }, basedOnTemplateId: null }),
      graphsSavedSince: () => Promise.resolve([]),
      graphOfVersion: () => Promise.resolve(null),
      currentVersion: () => Promise.resolve(null),
      updateData: jest.fn().mockResolvedValue({ flowVersionId: 'v2', triggerSecrets: [] }),
      publish: jest.fn().mockResolvedValue({ publishedVersionId: 'v1', publishedVersionNumber: 1, publishedAt: new Date() }),
    };
    const svc2 = new AssistService(
      repos.conv as unknown as Repository<AssistConversation>,
      repos.conv as unknown as Repository<AssistConversation>,
      repos.msg as unknown as Repository<AssistMessage>,
      repos.msg as unknown as Repository<AssistMessage>,
      eventEmitter as unknown as KFEventEmitterV2,
      new CostCalculatorService(makeCache()),
      new CanvasSummaryService(),
      fakeFlowTemplateContext(),
      new AssistStreamService(),
      flowsService,
      fakeTemplatesService(),
      {} as unknown as SecretRefsServiceP,
      { listManifests: () => [] },
      {} as unknown as ComponentAIMetadataServiceP,
      {} as unknown as ConnectorInstanceServiceP,
      defaultOkUserResolver,
      {} as unknown as ConnectorRegistryServiceP,
      {
        reserve: jest.fn().mockResolvedValue({ reservationId: null, warningTriggered: false }),
        release: jest.fn().mockResolvedValue(undefined),
        assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
        // Every turn now reserves regardless of funding source (bryced ruling
        // 2026-08-06) — these generic helper mocks don't exercise the credit
        // gate itself, so a fail-open null-id response keeps them on the same
        // "proceeds normally, falls back to the read-only check" path they took
        // before the hoist.
        reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: null }),
        releaseCredits: jest.fn().mockResolvedValue(undefined),
      } as unknown as BudgetGate,
      fakeUserService(AUTHORIZED_ASSIST_PERMS), // authorized assist user (see AUTHORIZED_ASSIST_PERMS) — request_user_input requires FLOW_EDIT
      null as unknown as RunsEnqueueService,
      null as unknown as RunsQueryService,
      null as unknown as RunsRerunService,
      null as unknown as RunsCancelService,
      null as unknown as RunInspectorService,
      fakeAssistUndoService(),
      fakeAssistCompaction(),
      nullOrgConfigRead,
      fakeOrgTitleService(),
      fakeUsageRecorder(),
      fakeCreditHeartbeat().asService,
      freeTurnLock,
    );
    spyBuildClient(svc2, anthropicMock);
    const sink = fakeSink();
    await svc2.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'connect to ADP' }, sink);
    // updateData MUST have been called before the form-prompt suspend so that
    // a subsequent resume turn can re-read the same workingFlowData.
    expect(flowsService.updateData).toHaveBeenCalledTimes(1);
    expect(sink.events.find((e) => e.type === 'form-prompt')).toBeTruthy();
    // FLOW_MUTATED event must also fire on suspend (canvas + listeners refresh).
    expect(events.find((e) => e.name === ASSIST_EVENTS.FLOW_MUTATED)).toBeTruthy();
  });

  it('an undo after the answer takes back what the turn did before it asked, too (svc-011-09)', async () => {
    const asks = { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu-ask', name: AssistToolNameENUM.REQUEST_USER_INPUT, input: { fields: [{ name: 'channel', label: 'Channel', kind: 'text', required: true }] } } };
    const end = { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 1, output_tokens: 1 } };
    const other = { ...OLD_STEP, id: '01890a5d-ac96-774b-bcce-b302099a8058' };
    const start = { nodes: [OLD_STEP, other], edges: [] };
    let draft: unknown = start;
    const flows = (svc as unknown as { flowsService: Record<'getById' | 'updateData', (...args: unknown[]) => Promise<unknown>> }).flowsService;
    jest.spyOn(flows, 'getById').mockImplementation(() => Promise.resolve({ id: 'flow-1', flowVersionId: 'v1', data: draft, basedOnTemplateId: null }));
    jest.spyOn(flows, 'updateData').mockImplementation((_o, _f, data) => {
      draft = structuredClone(data);
      return Promise.resolve({ flowVersionId: 'v2', triggerSecrets: [] });
    });
    const { AssistUndoService: RealUndo } = await import('./assist-undo.service.js');
    let row: unknown = null;
    const snapRepo = { upsert: (r: unknown) => Promise.resolve((row = r)), findOne: () => Promise.resolve(row) };
    const convRepo = { findOne: () => Promise.resolve({ id: 'conv' }) };
    const undo = new RealUndo(snapRepo as never, convRepo as never, flows as never, {} as never, {} as never);
    jest.replaceProperty(svc as unknown as { assistUndo: unknown }, 'assistUndo', undo);

    anthropicMock.messages.stream.mockReturnValueOnce(asyncIterable([removesOldStep, asks, end]));
    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'post it to the chat' }, fakeSink());
    expect(draft).toEqual({ nodes: [other], edges: [] });
    expect(await undo.getAvailability('org-1', 'flow-1')).toEqual({ available: false });

    const removesOther = { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu-2', name: AssistToolNameENUM.REMOVE_NODE, input: { vertexId: other.id } } };
    anthropicMock.messages.stream.mockReturnValueOnce(asyncIterable([removesOther, end])).mockReturnValueOnce(asyncIterable([{ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Done.' } }, end]));
    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { formSubmission: { callId: 'tu-ask', values: { channel: 'general' } } }, fakeSink());
    expect(draft).toEqual({ nodes: [], edges: [] });
    expect(await undo.getAvailability('org-1', 'flow-1')).toMatchObject({ available: true, preGraph: start });
  });

  describe('access that ends during a turn (svc-1015-09)', () => {
    const end = { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 7, output_tokens: 3 } };
    const says = (text: string) => asyncIterable([{ type: 'content_block_delta', delta: { type: 'text_delta', text } }, end]);
    const ACT = { sessionId: 's-1', adminUserId: 'user-1', effectiveUserId: 'member-1', effectiveOrgId: 'org-1' };
    let rights: { active: boolean; session: boolean; expiresAt: Date; staff: boolean; member: UserPermissionEntryDTO[] };
    let updateData: jest.Mock;

    beforeEach(() => {
      rights = { active: true, session: true, expiresAt: new Date(Date.now() + 60_000), staff: true, member: AUTHORIZED_ASSIST_PERMS };
      const parts = svc as unknown as { flowsService: Record<string, unknown>; userService: unknown; msgRepo: { manager: unknown } };
      updateData = jest.fn().mockResolvedValue({ flowVersionId: 'v2', triggerSecrets: [] });
      Object.assign(parts.flowsService, { getById: () => Promise.resolve({ id: 'flow-1', flowVersionId: 'v1', data: { nodes: [OLD_STEP], edges: [] } }), updateData });
      Object.assign(parts.msgRepo.manager as object, {
        countBy: (_entity: unknown, { userId }: { userId: { value: string[] } }) => Promise.resolve(rights.active ? userId.value.length : userId.value.length - 1),
        existsBy: (_entity: unknown, where: { expiresAt?: FindOperator<Date> }) => Promise.resolve(rights.session && (where.expiresAt?.type !== 'moreThan' || rights.expiresAt > where.expiresAt.value)),
      });
      parts.userService = {
        computeUserPermissions: (userId: string) => Promise.resolve(userId === ACT.adminUserId && getImpersonationContext() ? [{ organizationId: null, permissions: rights.staff ? [PermissionENUM.PLATFORM_IMPERSONATE] : [] }] : rights.member),
      };
    });

    /** The model changes the flow, access is lost while it answers for the second time with `then`. */
    const turn = async (lose: () => void, then: () => AsyncIterable<unknown>, isStaff = false) => {
      async function* later() {
        await Promise.resolve();
        lose();
        yield* then();
      }
      anthropicMock.messages.stream.mockReturnValueOnce(asyncIterable([removesOldStep, end])).mockReturnValueOnce(later());
      const sink = fakeSink();
      const send = () => svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'tidy up' }, sink);
      await (isStaff ? withImpersonationContext(ACT, send) : send());
      const answer = repos.messages.findLast((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT)!;
      return { asked: anthropicMock.messages.stream.mock.calls.length, errors: (answer.blocks as Array<{ kind: string; code?: string }>).flatMap((b) => (b.kind === 'error' ? [b] : [])), answer, sink };
    };
    const lost: Array<[name: string, lose: () => void, why: string, isStaff: boolean]> = [
      ['the account is closed', () => (rights.active = false), 'the account is closed', false],
      ['the person is out of the organization', () => (rights.member = [{ organizationId: 'org-2', permissions: [PermissionENUM.FLOW_EDIT] }]), 'you are no longer in this organization', false],
      ['the impersonation is ended', () => (rights.session = false), 'the impersonation is over', true],
      ['the session of staff has expired (svc-1015-11)', () => (rights.expiresAt = new Date(Date.now() - 1)), 'the impersonation is over', true],
      // A right of the whole platform is not lent to the staff (svc-1015-11).
      ['the target is only in another organization, and staff itself', () => (rights.member = [null, 'org-2'].map((organizationId) => ({ organizationId, permissions: [PermissionENUM.FLOW_EDIT] }))), 'you are no longer in this organization', true],
      ['the person may no longer edit flows', () => (rights.member = [{ organizationId: 'org-1', permissions: [PermissionENUM.FLOW_READ] }]), 'you may no longer edit flows in this organization', false],
      ['staff may not impersonate any more', () => (rights.staff = false), 'the impersonation is over', true],
    ];

    it.each(lost)('nothing is saved, and the model is not asked again: %s', async (_name, lose, why, isStaff) => {
      const anotherTool = () => asyncIterable([{ type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu-2', name: AssistToolNameENUM.GET_CREDENTIAL_SCHEMA, input: { vendor: 'slack' } } }, end]);
      const { asked, errors, answer, sink } = await turn(lose, anotherTool, isStaff);
      expect(asked).toBe(2);
      expect(updateData).not.toHaveBeenCalled();
      expect(errors).toEqual([{ kind: 'error', code: 'assist_access_ended', message: `Assist stopped: ${why}. Changes to the flow that were not saved yet are not kept.` }]);
      expect(sink.events.filter((e) => e.type === 'error')).toHaveLength(1);
      // The organization pays for what was used.
      expect(answer).toMatchObject({ inputTokens: 14, outputTokens: 6 });
    });

    it.each(lost)('nothing is saved at the end of the last answer: %s', async (_name, lose, _why, isStaff) => {
      const { errors } = await turn(lose, () => says('Done.'), isStaff);
      expect(updateData).not.toHaveBeenCalled();
      expect(errors.map((e) => e.code)).toEqual(['assist_access_ended']);
    });

    it('goes on and saves when the person loses another right than that of the chat', async () => {
      const { errors, asked } = await turn(
        () => (rights.member = [{ organizationId: 'org-1', permissions: [PermissionENUM.FLOW_EDIT] }]),
        () => says('Done.'),
      );
      expect(asked).toBe(2);
      expect(updateData).toHaveBeenCalledTimes(1);
      expect(errors).toEqual([]);
    });

    it('saves when nothing was lost, also for staff', async () => {
      await turn(
        () => undefined,
        () => says('Done.'),
        true,
      );
      expect(updateData).toHaveBeenCalledTimes(1);
    });

    it('does not begin a turn that waited for another until access was lost', async () => {
      rights.active = false;
      const sink = fakeSink();
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'tidy up' }, sink);
      expect(anthropicMock.messages.stream).not.toHaveBeenCalled();
      expect(repos.messages).toEqual([]);
      expect(sink.events).toMatchObject([{ type: 'error', code: 'assist_access_ended' }]);
    });
  });

  it('does NOT wedge the conversation when the suspend persist throws (finalizes the form-prompt anyway)', async () => {
    // Regression for flow 019f1ea7…: the model added a structurally-incomplete
    // node then called request_user_input. onSuspendPersist → updateData threw
    // (INVALID_COMPONENT_CONFIG), which — because the persist ran BEFORE the
    // assistant-message finalize — dropped the request_user_input tool_use +
    // form-prompt blocks. The form SSE had already been delivered, so the resumed
    // form-submission orphaned its tool_result and every later turn 400'd. The fix
    // makes the persist non-fatal: it must still finalize the assistant message
    // (with the tool-call + form-prompt) and never throw out of sendUserMessage.
    anthropicMock.messages.stream.mockReturnValueOnce(
      asyncIterable([
        removesOldStep,
        {
          type: 'content_block_start',
          content_block: {
            type: 'tool_use',
            id: 'tu-persist-fail',
            name: AssistToolNameENUM.REQUEST_USER_INPUT,
            input: { fields: [{ name: 'targetPath', label: 'Target path', kind: 'text', required: true }] },
          },
        },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 5, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
      ]),
    );
    const persistError = new UnprocessableEntityException({
      message: 'Flow graph invalid',
      errors: [{ code: 'INVALID_COMPONENT_CONFIG', nodeId: 'n1', componentId: 'core.data-mapper', field: 'config', message: 'config object is missing' }],
    });
    const flowsService = {
      getById: (_orgId: string, flowId: string) => Promise.resolve({ id: flowId, flowVersionId: 'v1', data: { nodes: [OLD_STEP], edges: [] }, basedOnTemplateId: null }),
      graphsSavedSince: () => Promise.resolve([]),
      graphOfVersion: () => Promise.resolve(null),
      currentVersion: () => Promise.resolve(null),
      updateData: jest.fn().mockRejectedValue(persistError),
      publish: jest.fn().mockResolvedValue({ publishedVersionId: 'v1', publishedVersionNumber: 1, publishedAt: new Date() }),
    };
    const svc2 = new AssistService(
      repos.conv as unknown as Repository<AssistConversation>,
      repos.conv as unknown as Repository<AssistConversation>,
      repos.msg as unknown as Repository<AssistMessage>,
      repos.msg as unknown as Repository<AssistMessage>,
      eventEmitter as unknown as KFEventEmitterV2,
      new CostCalculatorService(makeCache()),
      new CanvasSummaryService(),
      fakeFlowTemplateContext(),
      new AssistStreamService(),
      flowsService,
      fakeTemplatesService(),
      {} as unknown as SecretRefsServiceP,
      { listManifests: () => [] },
      {} as unknown as ComponentAIMetadataServiceP,
      {} as unknown as ConnectorInstanceServiceP,
      defaultOkUserResolver,
      {} as unknown as ConnectorRegistryServiceP,
      {
        reserve: jest.fn().mockResolvedValue({ reservationId: null, warningTriggered: false }),
        release: jest.fn().mockResolvedValue(undefined),
        assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
        // Every turn now reserves regardless of funding source (bryced ruling
        // 2026-08-06) — these generic helper mocks don't exercise the credit
        // gate itself, so a fail-open null-id response keeps them on the same
        // "proceeds normally, falls back to the read-only check" path they took
        // before the hoist.
        reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: null }),
        releaseCredits: jest.fn().mockResolvedValue(undefined),
      } as unknown as BudgetGate,
      fakeUserService(AUTHORIZED_ASSIST_PERMS),
      null as unknown as RunsEnqueueService,
      null as unknown as RunsQueryService,
      null as unknown as RunsRerunService,
      null as unknown as RunsCancelService,
      null as unknown as RunInspectorService,
      fakeAssistUndoService(),
      fakeAssistCompaction(),
      nullOrgConfigRead,
      fakeOrgTitleService(),
      fakeUsageRecorder(),
      fakeCreditHeartbeat().asService,
      freeTurnLock,
    );
    spyBuildClient(svc2, anthropicMock);
    const sink = fakeSink();

    // MUST NOT throw a dispatch_error — the conversation stays alive.
    await expect(svc2.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'upload to sftp' }, sink)).resolves.toBeUndefined();

    // The persist was attempted and failed…
    expect(flowsService.updateData).toHaveBeenCalledTimes(1);
    // …yet the assistant message was STILL finalized with the tool-call +
    // form-prompt blocks (so the resumed form-submission pairs its tool_result).
    const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    const persistedBlocks = (assistantMsg?.blocks ?? []) as Array<{ kind: string; toolName?: string; code?: string }>;
    expect(persistedBlocks.find((b) => b.kind === 'tool-call' && b.toolName === AssistToolNameENUM.REQUEST_USER_INPUT)).toBeTruthy();
    expect(persistedBlocks.find((b) => b.kind === 'form-prompt')).toBeTruthy();
    // A user-visible error block records why the flow didn't save.
    expect(persistedBlocks.find((b) => b.kind === 'error' && b.code === 'flow_persist_failed')).toBeTruthy();
    // The form still reaches the browser and the stream closes cleanly.
    expect(sink.events.find((e) => e.type === 'form-prompt')).toBeTruthy();
    expect(sink.events.find((e) => e.type === 'error' && (e as { code?: string }).code === 'flow_persist_failed')).toBeTruthy();
    expect(sink.events.at(-1)?.type).toBe('done');
  });

  // ---- Q4 (FLOWIO-TYPES-FU): end-of-turn 422 repair note + bounded retry ----
  //
  // Distinct from the suspend-persist test above: onEndOfTurn is the ONLY
  // persist path where the dispatch loop is still live, so a model-fixable
  // validation failure (422) can be turned into an in-band repair note and
  // retried within the SAME turn — mirroring F5's settle-nudge mechanism. A
  // non-422 (transient/infra) failure, or a SECOND consecutive failure, must
  // still fall back to today's unchanged flow_persist_failed error block.
  describe('Q4: end-of-turn flow-save 422 repair note', () => {
    function setFieldValueStream(callId: string) {
      return asyncIterable([
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: callId, name: AssistToolNameENUM.SET_FIELD_VALUE, input: { vertexId: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', fieldName: 'url', value: 'https://example.com' } },
        },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } },
      ]);
    }
    function textOnlyStream(text: string) {
      return asyncIterable([
        { type: 'content_block_delta', delta: { type: 'text_delta', text } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 5, output_tokens: 3 } },
      ]);
    }
    function buildSvc2(updateData: jest.Mock) {
      const components = { listManifests: () => [{ componentId: 'http.request', displayName: 'HTTP', inputs: [{ name: 'url', type: InputTypeENUM.STRING }], outputs: [] }] };
      const flowsService = {
        getById: (_orgId: string, flowId: string) =>
          Promise.resolve({ id: flowId, flowVersionId: 'v1', data: { nodes: [{ id: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'http.request' } }], edges: [] }, basedOnTemplateId: null }),
        graphsSavedSince: () => Promise.resolve([]),
        graphOfVersion: () => Promise.resolve(null),
        currentVersion: () => Promise.resolve(null),
        updateData,
        publish: jest.fn().mockResolvedValue({ publishedVersionId: 'v1', publishedVersionNumber: 1, publishedAt: new Date() }),
      };
      return new AssistService(
        repos.conv as unknown as Repository<AssistConversation>,
        repos.conv as unknown as Repository<AssistConversation>,
        repos.msg as unknown as Repository<AssistMessage>,
        repos.msg as unknown as Repository<AssistMessage>,
        eventEmitter as unknown as KFEventEmitterV2,
        new CostCalculatorService(makeCache()),
        new CanvasSummaryService(),
        fakeFlowTemplateContext(),
        new AssistStreamService(),
        flowsService,
        fakeTemplatesService(),
        {} as unknown as SecretRefsServiceP,
        components,
        {} as unknown as ComponentAIMetadataServiceP,
        {} as unknown as ConnectorInstanceServiceP,
        defaultOkUserResolver,
        {} as unknown as ConnectorRegistryServiceP,
        {
          reserve: jest.fn().mockResolvedValue({ reservationId: null, warningTriggered: false }),
          release: jest.fn().mockResolvedValue(undefined),
          assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
          // Every turn now reserves regardless of funding source (bryced ruling
          // 2026-08-06) — these generic helper mocks don't exercise the credit
          // gate itself, so a fail-open null-id response keeps them on the same
          // "proceeds normally, falls back to the read-only check" path they took
          // before the hoist.
          reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: null }),
          releaseCredits: jest.fn().mockResolvedValue(undefined),
        } as unknown as BudgetGate,
        fakeUserService(AUTHORIZED_ASSIST_PERMS),
        null as unknown as RunsEnqueueService,
        null as unknown as RunsQueryService,
        null as unknown as RunsRerunService,
        null as unknown as RunsCancelService,
        null as unknown as RunInspectorService,
        fakeAssistUndoService(),
        fakeAssistCompaction(),
        nullOrgConfigRead,
        fakeOrgTitleService(),
        fakeUsageRecorder(),
        fakeCreditHeartbeat().asService,
        freeTurnLock,
      );
    }

    it('(1) a 422 end-of-turn save is surfaced as an in-band repair note, NOT a user-visible error — the turn continues and the retry succeeds', async () => {
      const persistError = new UnprocessableEntityException({ message: 'Flow graph invalid', errors: [{ code: 'MISSING_REQUIRED_INPUT', nodeId: 'v1', componentId: 'http.request' }] });
      const updateData = jest.fn().mockRejectedValueOnce(persistError).mockResolvedValueOnce({ flowVersionId: 'v2', triggerSecrets: [] });
      const svc2 = buildSvc2(updateData);
      const anthropicBypass = {
        messages: {
          stream: jest.fn().mockReturnValueOnce(setFieldValueStream('tu-q4-1')).mockReturnValueOnce(textOnlyStream('Done.')).mockReturnValueOnce(textOnlyStream('Fixed and saved.')),
        },
      };
      spyBuildClient(svc2, anthropicBypass);
      const sink = fakeSink();

      await svc2.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'set the url' }, sink);

      // Three LLM round-trips this turn: the tool call, the settle that hit the
      // 422, and the retry after the repair note.
      expect(anthropicBypass.messages.stream).toHaveBeenCalledTimes(3);
      expect(updateData).toHaveBeenCalledTimes(2);

      // The 3rd call's messages carry the repair note as a plain user turn —
      // in-band, reaching the model like any other context.
      const thirdCallMessages = (anthropicBypass.messages.stream.mock.calls[2] as [{ messages: Array<{ role: string; content: unknown }> }])[0].messages;
      const noteTurn = thirdCallMessages.find((m) => m.role === 'user' && JSON.stringify(m.content).includes('System note:') && JSON.stringify(m.content).includes('MISSING_REQUIRED_INPUT'));
      expect(noteTurn).toBeTruthy();

      // NOT surfaced to the user: no flow_persist_failed block/event, and the
      // note text itself is never persisted (transient — mirrors F5).
      const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
      const persistedBlocks = (assistantMsg?.blocks ?? []) as Array<{ kind: string; code?: string }>;
      expect(persistedBlocks.find((b) => b.kind === 'error' && b.code === 'flow_persist_failed')).toBeUndefined();
      expect(persistedBlocks.some((b) => JSON.stringify(b).includes('System note:'))).toBe(false);
      expect(sink.events.some((e) => e.type === 'error')).toBe(false);
      expect(sink.events.some((e) => JSON.stringify(e).includes('System note:'))).toBe(false);

      // Turn still finalizes cleanly: exactly one assistant row, one `done` event.
      expect(repos.messages.filter((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT)).toHaveLength(1);
      expect(sink.events.at(-1)?.type).toBe('done');
    });

    it('(2) a NON-422 (transient) end-of-turn save failure rethrows exactly as today — no repair note, standard flow_persist_failed block, no retry', async () => {
      const transientError = new Error('ECONNREFUSED: database unavailable');
      const updateData = jest.fn().mockRejectedValueOnce(transientError);
      const svc2 = buildSvc2(updateData);
      const anthropicBypass = {
        messages: {
          stream: jest.fn().mockReturnValueOnce(setFieldValueStream('tu-q4-2')).mockReturnValueOnce(textOnlyStream('Done.')),
        },
      };
      spyBuildClient(svc2, anthropicBypass);
      const sink = fakeSink();

      await svc2.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'set the url' }, sink);

      // No retry round-trip: exactly the tool call + the settle. A transient
      // failure is not model-fixable, so there is nothing to repair-and-retry.
      expect(anthropicBypass.messages.stream).toHaveBeenCalledTimes(2);
      expect(updateData).toHaveBeenCalledTimes(1);

      const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
      const persistedBlocks = (assistantMsg?.blocks ?? []) as Array<{ kind: string; code?: string }>;
      expect(persistedBlocks.find((b) => b.kind === 'error' && b.code === 'flow_persist_failed')).toBeTruthy();
      expect(sink.events.find((e) => e.type === 'error' && (e as { code?: string }).code === 'flow_persist_failed')).toBeTruthy();
      expect(sink.events.at(-1)?.type).toBe('done');
    });

    it('(3) a SECOND consecutive 422 (the model did not fix it) falls back to the standard error block — bounded retry, no infinite loop', async () => {
      const persistError1 = new UnprocessableEntityException({ message: 'Flow graph invalid', errors: [{ code: 'MISSING_REQUIRED_INPUT', nodeId: 'v1', componentId: 'http.request' }] });
      const persistError2 = new UnprocessableEntityException({ message: 'Flow graph invalid', errors: [{ code: 'MISSING_REQUIRED_INPUT', nodeId: 'v1', componentId: 'http.request' }] });
      const updateData = jest.fn().mockRejectedValueOnce(persistError1).mockRejectedValueOnce(persistError2);
      const svc2 = buildSvc2(updateData);
      const anthropicBypass = {
        messages: {
          stream: jest.fn().mockReturnValueOnce(setFieldValueStream('tu-q4-3')).mockReturnValueOnce(textOnlyStream('Done.')).mockReturnValueOnce(textOnlyStream('Still done.')),
        },
      };
      spyBuildClient(svc2, anthropicBypass);
      const sink = fakeSink();

      await svc2.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'set the url' }, sink);

      // Exactly ONE repair round-trip is granted — the second failure stands.
      expect(anthropicBypass.messages.stream).toHaveBeenCalledTimes(3);
      expect(updateData).toHaveBeenCalledTimes(2);

      const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
      const persistedBlocks = (assistantMsg?.blocks ?? []) as Array<{ kind: string; code?: string }>;
      expect(persistedBlocks.filter((b) => b.kind === 'error' && b.code === 'flow_persist_failed')).toHaveLength(1);
      expect(sink.events.at(-1)?.type).toBe('done');
    });

    // The conversation keeps the calls of finished rounds, so the flow must too.
    describe('a later round fails', () => {
      const cutOff = asyncIterable([{ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Now I will' } }]);
      const savedUrl = (updateData: jest.Mock) => ((updateData.mock.calls.at(-1) as unknown[])[2] as { nodes: Array<{ data: { url?: string } }> }).nodes[0].data.url;

      it.each([
        ['the stream ends without a stop reason', () => cutOff],
        ['the provider returns an error', (sink: ReturnType<typeof fakeSink>) => (void sink, { [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error('overloaded')) }) })],
        ['the client disconnects', (sink: ReturnType<typeof fakeSink>) => abortingStream(sink)],
      ])('saves the edits of the finished rounds when %s', async (_name, failingRound) => {
        const updateData = jest.fn().mockResolvedValue({ flowVersionId: 'v2', triggerSecrets: [] });
        const svc2 = buildSvc2(updateData);
        const sink = fakeSink();
        spyBuildClient(svc2, { messages: { stream: jest.fn().mockReturnValueOnce(setFieldValueStream('tu-1')).mockReturnValueOnce(failingRound(sink)) } });

        await svc2.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'set the url' }, sink).catch(() => undefined);

        expect(updateData).toHaveBeenCalledTimes(1);
        expect(savedUrl(updateData)).toBe('https://example.com');
      });

      it('tries once more to save when the round that was to repair the flow fails', async () => {
        const invalid = new UnprocessableEntityException({ message: 'Flow graph invalid', errors: [{ code: 'MISSING_REQUIRED_INPUT', componentId: 'http.request' }] });
        const updateData = jest.fn().mockRejectedValueOnce(invalid).mockResolvedValueOnce({ flowVersionId: 'v2', triggerSecrets: [] });
        const svc2 = buildSvc2(updateData);
        const stream = jest.fn().mockReturnValueOnce(setFieldValueStream('tu-1')).mockReturnValueOnce(textOnlyStream('Done.')).mockReturnValueOnce(setFieldValueStream('tu-2')).mockReturnValueOnce(cutOff);
        spyBuildClient(svc2, { messages: { stream } });

        await svc2.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'set the url' }, fakeSink()).catch(() => undefined);

        expect(stream).toHaveBeenCalledTimes(4);
        expect(updateData).toHaveBeenCalledTimes(2);
      });

      it('tries once more to save when the round that was to repair the flow is refused', async () => {
        const invalid = new UnprocessableEntityException({ message: 'Flow graph invalid', errors: [{ code: 'MISSING_REQUIRED_INPUT', componentId: 'http.request' }] });
        const updateData = jest.fn().mockRejectedValueOnce(invalid).mockResolvedValueOnce({ flowVersionId: 'v2', triggerSecrets: [] });
        const svc2 = buildSvc2(updateData);
        const refused = asyncIterable([{ type: 'message_delta', delta: { stop_reason: 'refusal' }, usage: { input_tokens: 5, output_tokens: 1 } }]);
        const stream = jest.fn().mockReturnValueOnce(setFieldValueStream('tu-1')).mockReturnValueOnce(textOnlyStream('Done.')).mockReturnValueOnce(setFieldValueStream('tu-2')).mockReturnValueOnce(refused);
        spyBuildClient(svc2, { messages: { stream } });

        await svc2.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'set the url' }, fakeSink());

        expect(updateData).toHaveBeenCalledTimes(2);
      });
    });
  });

  // ---- FLOWIO-TYPES-FU (e): confirm-resume 422 repair note ----
  //
  // Sibling to the Q4 block above (onEndOfTurn) and to "does NOT wedge... suspend
  // persist" earlier in this file (onSuspendPersist — deliberately NOT given a
  // repair note, since the turn ends regardless right after that persist).
  // onConfirmResumePersist is the OTHER persist step where the dispatch loop is
  // still live afterward, so a model-fixable 422 there can also be converted
  // into an in-band repair note instead of an immediate user-visible error —
  // riding alongside the confirmed tool's tool_result in the SAME user turn
  // (the dispatch loop hasn't streamed yet, so there's no prior assistant turn
  // to interleave a separate note message with). Shares the SAME one-shot-per-
  // turn repair budget as onEndOfTurn (flowSaveRepairUsed) — a turn can never
  // get two repair loops.
  describe('FLOWIO-TYPES-FU (e): confirm-resume flow-save 422 repair note', () => {
    // Mutates workingFlowData for real (mirrors a real mutation tool) so the
    // graph's stable hash actually changes after the confirmed call — otherwise
    // FU-8's content-aware skip would no-op the LATER end-of-turn persist
    // attempt regardless of whether the confirm-resume attempt above it
    // succeeded or 422'd, masking the very call this describe block tests.
    const confirmMutationHandler = jest.fn((_args: unknown, ctx: { workingFlowData?: { nodes: Array<{ id: string; type: string; position: { x: number; y: number }; data: Record<string, unknown> }>; edges: unknown[] } }) => {
      ctx.workingFlowData?.nodes.push({ id: 'v1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'http.request' } });
      return Promise.resolve({ applied: true });
    });
    const confirmMutationTool: RegistryTools[number] & {
      consequenceFor: () => 'confirm';
      confirmationSummary: () => { title: string; detail: string };
    } = {
      name: AssistToolNameENUM.SET_FIELD_VALUE,
      description: 'set a field value',
      inputSchema: z.object({ vertexId: z.string(), fieldName: z.string(), value: z.unknown() }),
      outputSchema: null as unknown as z.ZodTypeAny,
      mcpReadOnly: false,
      surfaces: ['flow'] as const,
      requiredPermissions: PermissionENUM.FLOW_EDIT,
      handler: confirmMutationHandler,
      // Unconditionally consequential (unlike U4's mode-gated run_flow) — every
      // call to this fake tool suspends for confirmation, keeping the fixtures
      // below focused on the confirm-resume persist path itself.
      consequenceFor: () => 'confirm',
      confirmationSummary: () => ({ title: 'Set field value', detail: 'url' }),
    };

    beforeAll(() => {
      assistToolsOverride = [confirmMutationTool];
    });

    beforeEach(() => {
      confirmMutationHandler.mockClear();
    });

    afterAll(() => {
      assistToolsOverride = null;
      jest.resetModules();
    });

    function suspendStream(callId: string) {
      return asyncIterable([
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: callId, name: AssistToolNameENUM.SET_FIELD_VALUE, input: { vertexId: 'v1', fieldName: 'url', value: 'https://example.com' } },
        },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } },
      ]);
    }
    function textOnlyStream(text: string) {
      return asyncIterable([
        { type: 'content_block_delta', delta: { type: 'text_delta', text } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 5, output_tokens: 3 } },
      ]);
    }
    type StreamMsg = { role: string; content: unknown };
    function streamCallMessages(stream: jest.Mock, callIndex: number): StreamMsg[] {
      const call = stream.mock.calls[callIndex] as [{ messages: StreamMsg[] }];
      return call[0].messages;
    }

    async function buildSvc(updateData: jest.Mock) {
      const { AssistService: LocalAssistService } = await import('./assist.service.js');
      const repos = fakeRepoFactory();
      const eventEmitter = { emit: jest.fn() };
      const msg = repos.msg as unknown as { update: (where: { id: string }, partial: Record<string, unknown>) => Promise<unknown> };
      msg.update = (where, partial) => {
        const row = repos.messages.find((m) => m.id === where.id);
        if (row) Object.assign(row, partial);
        return Promise.resolve({ affected: row ? 1 : 0 });
      };
      const flowsService = {
        getById: (_orgId: string, flowId: string) => Promise.resolve({ id: flowId, flowVersionId: 'v1', data: { nodes: [], edges: [] }, basedOnTemplateId: null }),
        graphsSavedSince: () => Promise.resolve([]),
        graphOfVersion: () => Promise.resolve(null),
        currentVersion: () => Promise.resolve(null),
        updateData,
        publish: jest.fn().mockResolvedValue({ publishedVersionId: 'v1', publishedVersionNumber: 1, publishedAt: new Date() }),
      };
      const localSvc = new LocalAssistService(
        repos.conv as unknown as Repository<AssistConversation>,
        repos.conv as unknown as Repository<AssistConversation>,
        repos.msg as unknown as Repository<AssistMessage>,
        repos.msg as unknown as Repository<AssistMessage>,
        eventEmitter as unknown as KFEventEmitterV2,
        new CostCalculatorService(makeCache()),
        new CanvasSummaryService(),
        fakeFlowTemplateContext(),
        new AssistStreamService(),
        flowsService,
        fakeTemplatesService(),
        {} as unknown as SecretRefsServiceP,
        { listManifests: () => [] },
        {} as unknown as ComponentAIMetadataServiceP,
        {} as unknown as ConnectorInstanceServiceP,
        defaultOkUserResolver,
        {} as unknown as ConnectorRegistryServiceP,
        {
          reserve: jest.fn().mockResolvedValue({ reservationId: null, warningTriggered: false }),
          release: jest.fn().mockResolvedValue(undefined),
          assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
          // Every turn now reserves regardless of funding source (bryced ruling
          // 2026-08-06) — these generic helper mocks don't exercise the credit
          // gate itself, so a fail-open null-id response keeps them on the same
          // "proceeds normally, falls back to the read-only check" path they took
          // before the hoist.
          reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: null }),
          releaseCredits: jest.fn().mockResolvedValue(undefined),
        } as unknown as BudgetGate,
        fakeUserService([{ organizationId: 'org-1', permissions: [PermissionENUM.FLOW_EDIT] }]),
        null as unknown as RunsEnqueueService,
        null as unknown as RunsQueryService,
        null as unknown as RunsRerunService,
        null as unknown as RunsCancelService,
        null as unknown as RunInspectorService,
        fakeAssistUndoService(),
        fakeAssistCompaction(),
        nullOrgConfigRead,
        fakeOrgTitleService(),
        fakeUsageRecorder(),
        fakeCreditHeartbeat().asService,
        freeTurnLock,
      );
      return { localSvc, repos };
    }

    it('(1) a 422 on confirm-resume is surfaced as an in-band repair note riding with the tool_result — NOT a user-visible error — and the turn completes once the end-of-turn save succeeds', async () => {
      jest.resetModules();
      // isFlowValidation422 does `e instanceof UnprocessableEntityException` INSIDE
      // the freshly-reimported assist.service.js — so the fixture must be built
      // from the SAME post-resetModules() @nestjs/common instance, not the test
      // file's top-level static import (a different class identity once the
      // module registry has been reset — instanceof would otherwise silently
      // fail and fall through to the non-repair path).
      const { UnprocessableEntityException: FreshUPE } = await import('@nestjs/common');
      const persistError = new FreshUPE({ message: 'Flow graph invalid', errors: [{ code: 'MISSING_REQUIRED_INPUT', nodeId: 'v1', componentId: 'http.request' }] });
      // Call order: (A) turn 1's suspend-for-confirmation has changed nothing,
      // so it saves nothing (svc-947-01); (B) turn 2's confirm-resume pre-step — 422 (the
      // confirmed handler already mutated workingFlowData, so this is a REAL
      // attempt, not a FU-8 no-op); (C) turn 2's end-of-turn — succeeds. (C)
      // is NOT skipped by FU-8 even though (B) never advanced
      // what is known as saved: the graph now differs from the pre-turn baseline
      // regardless of whether (B)'s persist itself succeeded.
      const updateData = jest.fn().mockRejectedValueOnce(persistError).mockResolvedValueOnce({ flowVersionId: 'v2', triggerSecrets: [] });
      const { localSvc, repos } = await buildSvc(updateData);
      const anthropic = { messages: { stream: jest.fn().mockReturnValueOnce(suspendStream('tu-cr-1')).mockReturnValueOnce(textOnlyStream('Fixed and saved.')) } };
      spyBuildClient(localSvc, anthropic);

      // Turn 1 — suspend.
      await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'set the url' }, fakeSink());
      expect(confirmMutationHandler).not.toHaveBeenCalled();

      // Turn 2 — confirm.
      const sink2 = fakeSink();
      await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { formSubmission: { callId: 'tu-cr-1', values: { __confirmation: true, confirmed: true } as unknown as Record<string, never> } }, sink2);

      // Handler ran once (the confirmed re-dispatch). updateData was called
      // twice: the confirm-resume pre-step
      // attempt (422), and the later end-of-turn attempt (succeeds).
      expect(confirmMutationHandler).toHaveBeenCalledTimes(1);
      expect(updateData).toHaveBeenCalledTimes(2);

      // Two LLM calls total across both turns: turn 1's tool call, and turn 2's
      // dispatch-loop stream carrying the repair note.
      expect(anthropic.messages.stream).toHaveBeenCalledTimes(2);
      const turn2Messages = streamCallMessages(anthropic.messages.stream, 1);
      const lastUser = [...turn2Messages].reverse().find((m) => m.role === 'user');
      const contentArr = lastUser!.content as Array<{ type: string; tool_use_id?: string; text?: string }>;
      // Both blocks ride in the SAME user turn: the tool_result for the
      // confirmed call AND the repair note text.
      expect(contentArr.find((c) => c.type === 'tool_result' && c.tool_use_id === 'tu-cr-1')).toBeTruthy();
      expect(contentArr.find((c) => c.type === 'text' && c.text?.includes('System note:') && c.text?.includes('MISSING_REQUIRED_INPUT'))).toBeTruthy();

      // NOT surfaced to the user: no flow_persist_failed block/event this turn.
      const assistantMsgs = repos.messages.filter((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
      const turn2Assistant = assistantMsgs[assistantMsgs.length - 1];
      const persistedBlocks = (turn2Assistant?.blocks ?? []) as Array<{ kind: string; code?: string }>;
      expect(persistedBlocks.find((b) => b.kind === 'error' && b.code === 'flow_persist_failed')).toBeUndefined();
      expect(sink2.events.some((e) => e.type === 'error')).toBe(false);
      expect(sink2.events.at(-1)?.type).toBe('done');
    });

    it("(2) a NON-422 (transient) confirm-resume save failure falls back to today's behavior — no repair note, standard flow_persist_failed block", async () => {
      jest.resetModules();
      // A plain Error is never `instanceof UnprocessableEntityException` in ANY
      // module epoch, so no fresh-import dance is needed here (unlike test (1)
      // and (3)) — isFlowValidation422 must return false regardless.
      const transientError = new Error('ECONNREFUSED: database unavailable');
      // (A) turn 1 suspend — succeeds; (B) confirm-resume pre-step — transient
      // (non-422); (C) end-of-turn — succeeds (the confirmed mutation still
      // changed the graph, so (C) is a real attempt, not an FU-8 no-op).
      const updateData = jest.fn().mockRejectedValueOnce(transientError).mockResolvedValueOnce({ flowVersionId: 'v2', triggerSecrets: [] });
      const { localSvc, repos } = await buildSvc(updateData);
      const anthropic = { messages: { stream: jest.fn().mockReturnValueOnce(suspendStream('tu-cr-2')).mockReturnValueOnce(textOnlyStream('Done.')) } };
      spyBuildClient(localSvc, anthropic);

      await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'set the url' }, fakeSink());
      const sink2 = fakeSink();
      await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { formSubmission: { callId: 'tu-cr-2', values: { __confirmation: true, confirmed: true } as unknown as Record<string, never> } }, sink2);
      expect(updateData).toHaveBeenCalledTimes(2);

      // No repair note: the very next stream call's messages carry ONLY the
      // tool_result, no sibling text block — isFlowValidation422 correctly
      // rejects a plain transient Error even at this new call site.
      const turn2Messages = streamCallMessages(anthropic.messages.stream, 1);
      const lastUser = [...turn2Messages].reverse().find((m) => m.role === 'user');
      const contentArr = lastUser!.content as Array<{ type: string }>;
      expect(contentArr).toHaveLength(1);
      expect(contentArr[0].type).toBe('tool_result');

      const assistantMsgs = repos.messages.filter((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
      const turn2Assistant = assistantMsgs[assistantMsgs.length - 1];
      const persistedBlocks = (turn2Assistant?.blocks ?? []) as Array<{ kind: string; code?: string }>;
      expect(persistedBlocks.find((b) => b.kind === 'error' && b.code === 'flow_persist_failed')).toBeTruthy();
      expect(sink2.events.find((e) => e.type === 'error' && (e as { code?: string }).code === 'flow_persist_failed')).toBeTruthy();
      expect(sink2.events.at(-1)?.type).toBe('done');
    });

    it('(3) the repair budget is SHARED across confirm-resume and end-of-turn — a confirm-resume repair note blocks a second repair chance at end-of-turn', async () => {
      jest.resetModules();
      // See test (1): the fixtures must be built from the SAME post-
      // resetModules() @nestjs/common instance the freshly-reimported
      // assist.service.js will `instanceof`-check against.
      const { UnprocessableEntityException: FreshUPE } = await import('@nestjs/common');
      const persistError1 = new FreshUPE({ message: 'Flow graph invalid', errors: [{ code: 'MISSING_REQUIRED_INPUT', nodeId: 'v1', componentId: 'http.request' }] });
      const persistError2 = new FreshUPE({ message: 'Flow graph invalid', errors: [{ code: 'MISSING_REQUIRED_INPUT', nodeId: 'v1', componentId: 'http.request' }] });
      // (A) turn 1 suspend — succeeds; (B) confirm-resume pre-step — 422
      // (spends the turn's one repair chance); (C) end-of-turn — a SECOND 422,
      // now with no budget left (the confirmed mutation changed the graph, so
      // (C) is a real attempt — not skipped by FU-8).
      const updateData = jest.fn().mockRejectedValueOnce(persistError1).mockRejectedValueOnce(persistError2);
      const { localSvc, repos } = await buildSvc(updateData);
      const anthropic = { messages: { stream: jest.fn().mockReturnValueOnce(suspendStream('tu-cr-3')).mockReturnValueOnce(textOnlyStream('Still broken.')) } };
      spyBuildClient(localSvc, anthropic);

      await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'set the url' }, fakeSink());
      const sink2 = fakeSink();
      await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { formSubmission: { callId: 'tu-cr-3', values: { __confirmation: true, confirmed: true } as unknown as Record<string, never> } }, sink2);

      // The confirm-resume 422 spent the turn's ONE repair chance; the model's
      // reply is plain text (settles), so onEndOfTurn's own 422 gets no repair
      // note and falls straight to the static error block — no third LLM call,
      // proving the budget is shared rather than per-call-site.
      expect(anthropic.messages.stream).toHaveBeenCalledTimes(2);
      expect(updateData).toHaveBeenCalledTimes(2);

      const assistantMsgs = repos.messages.filter((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
      const turn2Assistant = assistantMsgs[assistantMsgs.length - 1];
      const persistedBlocks = (turn2Assistant?.blocks ?? []) as Array<{ kind: string; code?: string }>;
      expect(persistedBlocks.filter((b) => b.kind === 'error' && b.code === 'flow_persist_failed')).toHaveLength(1);
      expect(sink2.events.at(-1)?.type).toBe('done');
    });

    // Negative control: proves the repair-note mechanism is gated to the
    // failure path, not unconditionally injected. Tests (1)-(3) all involve a
    // rejection somewhere in the persist chain — none of them alone would
    // catch a bug where a note (or an error block) fires regardless of
    // outcome. A fully clean run (every updateData call succeeds) must
    // produce NEITHER a repair note NOR a flow_persist_failed block anywhere,
    // and the turn count/shape must match the plain (pre-(e)) confirm-resume
    // path exactly: one stream call per turn, no extra dispatch-loop
    // iteration.
    it('(4) negative control — a fully clean confirm-resume (no failure anywhere) produces no repair note and no error block', async () => {
      jest.resetModules();
      const updateData = jest.fn().mockResolvedValue({ flowVersionId: 'v2', triggerSecrets: [] });
      const { localSvc, repos } = await buildSvc(updateData);
      const anthropic = { messages: { stream: jest.fn().mockReturnValueOnce(suspendStream('tu-cr-4')).mockReturnValueOnce(textOnlyStream('Done.')) } };
      spyBuildClient(localSvc, anthropic);

      await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'set the url' }, fakeSink());
      const sink2 = fakeSink();
      await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { formSubmission: { callId: 'tu-cr-4', values: { __confirmation: true, confirmed: true } as unknown as Record<string, never> } }, sink2);

      // Exactly one stream call per turn — no repair-note-triggered "continue"
      // ever fires, because there was never a failure to repair.
      expect(anthropic.messages.stream).toHaveBeenCalledTimes(2);
      // Turn 1 changed nothing; confirm-resume is the one genuine write. Unlike tests
      // (1)-(3), the confirm-resume attempt here SUCCEEDS, so it advances
      // what is known as saved to the now-mutated graph — the later
      // end-of-turn attempt sees no further change and correctly no-ops via
      // FU-8 (content-aware skip), not a second real write.
      expect(updateData).toHaveBeenCalledTimes(1);

      const turn2Messages = streamCallMessages(anthropic.messages.stream, 1);
      const lastUser = [...turn2Messages].reverse().find((m) => m.role === 'user');
      const contentArr = lastUser!.content as Array<{ type: string }>;
      expect(contentArr).toHaveLength(1);
      expect(contentArr[0].type).toBe('tool_result');

      const assistantMsgs = repos.messages.filter((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
      const turn2Assistant = assistantMsgs[assistantMsgs.length - 1];
      const persistedBlocks = (turn2Assistant?.blocks ?? []) as Array<{ kind: string; code?: string }>;
      expect(persistedBlocks.find((b) => b.kind === 'error' && b.code === 'flow_persist_failed')).toBeUndefined();
      expect(sink2.events.some((e) => e.type === 'error')).toBe(false);
      expect(sink2.events.some((e) => JSON.stringify(e).includes('System note:'))).toBe(false);
      expect(sink2.events.at(-1)?.type).toBe('done');
    });
  });

  it.each([
    ['pushes the signing secret out-of-band (SSE) and records a plaintext-free block', false],
    ['says that the signing secret was not delivered when the person left before (svc-933-07)', true],
  ])('%s', async (_name, left) => {
    // Arrange: a flow that already has a connector webhook trigger node (wh1).
    // The LLM removes another step and requests user input — this triggers
    // onSuspendPersist, which calls updateData, returning a freshly-minted signing secret.
    // Asserts: (1) the plaintext arrives in a trigger-secret SSE event, and
    // (2) the persisted assistant-message blocks carry a plaintext-free marker
    //     (the LLM context never contains the signing secret).
    anthropicMock.messages.stream.mockReturnValueOnce(
      asyncIterable([
        removesOldStep,
        {
          type: 'content_block_start',
          content_block: {
            type: 'tool_use',
            id: 'tu-ts-1',
            name: AssistToolNameENUM.REQUEST_USER_INPUT,
            input: { fields: [{ name: 'webhookUrl', label: 'Webhook URL', kind: 'text', required: true }] },
          },
        },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
      ]),
    );
    const flowsService = {
      getById: (_orgId: string, flowId: string) =>
        Promise.resolve({
          id: flowId,
          flowVersionId: 'v1',
          data: {
            nodes: [{ id: 'wh1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'adp.adp_trigger' } }, OLD_STEP],
            edges: [],
          },
          basedOnTemplateId: null,
        }),
      graphsSavedSince: () => Promise.resolve([]),
      graphOfVersion: () => Promise.resolve(null),
      currentVersion: () => Promise.resolve(null),
      updateData: jest.fn(() => {
        if (left) sink.close();
        return Promise.resolve({ flowVersionId: 'v2', triggerSecrets: [{ vertexId: 'wh1', signingSecret: 'plain-sig' }] });
      }),
      publish: jest.fn().mockResolvedValue({ publishedVersionId: 'v1', publishedVersionNumber: 1, publishedAt: new Date() }),
    };
    const svc2 = new AssistService(
      repos.conv as unknown as Repository<AssistConversation>,
      repos.conv as unknown as Repository<AssistConversation>,
      repos.msg as unknown as Repository<AssistMessage>,
      repos.msg as unknown as Repository<AssistMessage>,
      eventEmitter as unknown as KFEventEmitterV2,
      new CostCalculatorService(makeCache()),
      new CanvasSummaryService(),
      fakeFlowTemplateContext(),
      new AssistStreamService(),
      flowsService,
      fakeTemplatesService(),
      {} as unknown as SecretRefsServiceP,
      { listManifests: () => [] },
      {} as unknown as ComponentAIMetadataServiceP,
      {} as unknown as ConnectorInstanceServiceP,
      defaultOkUserResolver,
      {} as unknown as ConnectorRegistryServiceP,
      {
        reserve: jest.fn().mockResolvedValue({ reservationId: null, warningTriggered: false }),
        release: jest.fn().mockResolvedValue(undefined),
        assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
        // Every turn now reserves regardless of funding source (bryced ruling
        // 2026-08-06) — these generic helper mocks don't exercise the credit
        // gate itself, so a fail-open null-id response keeps them on the same
        // "proceeds normally, falls back to the read-only check" path they took
        // before the hoist.
        reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: null }),
        releaseCredits: jest.fn().mockResolvedValue(undefined),
      } as unknown as BudgetGate,
      fakeUserService(AUTHORIZED_ASSIST_PERMS),
      null as unknown as RunsEnqueueService,
      null as unknown as RunsQueryService,
      null as unknown as RunsRerunService,
      null as unknown as RunsCancelService,
      null as unknown as RunInspectorService,
      fakeAssistUndoService(),
      fakeAssistCompaction(),
      nullOrgConfigRead,
      fakeOrgTitleService(),
      fakeUsageRecorder(),
      fakeCreditHeartbeat().asService,
      freeTurnLock,
    );
    spyBuildClient(svc2, anthropicMock);

    const sink = fakeSink();
    await svc2.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'configure webhook' }, sink);

    if (left) {
      const saved = JSON.stringify(repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT)?.blocks);
      expect(saved).toContain('trigger_secret_not_delivered');
      expect(saved).not.toMatch(/trigger-secret-delivered|plain-sig/);
      expect(sink.events.filter((e) => e.type === 'trigger-secret')).toEqual([]);
      return;
    }

    // (1) The trigger-secret SSE event must carry the plaintext signing secret.
    const reveal = sink.events.find((e) => e.type === 'trigger-secret') as { type: 'trigger-secret'; vertexId: string; componentId: string; signingSecret: string } | undefined;
    expect(reveal?.signingSecret).toBe('plain-sig');
    expect(reveal?.componentId).toBe('adp.adp_trigger');

    // (2) The persisted assistant-message blocks must contain the marker but
    //     must NOT contain the plaintext signing secret anywhere.
    const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    const savedBlocks = assistantMsg?.blocks;
    const persisted = JSON.stringify(savedBlocks);
    expect(persisted).toContain('trigger-secret-delivered');
    expect(persisted).not.toContain('plain-sig');
  });

  it('does NOT persist (no new version, no FLOW_MUTATED) when the turn leaves the graph unchanged (FU-8)', async () => {
    // FU-8: a no-op turn (pure Q&A, or a publish that does not touch the graph)
    // must not mint a throwaway flow_versions row or emit FLOW_MUTATED. The
    // end-of-turn persist is content-aware: it skips updateData when the working
    // graph is byte-identical (by stable hash) to what is already persisted.
    // Uses a NON-empty seed graph to prove an unchanged real graph also skips.
    anthropicMock.messages.stream.mockReturnValueOnce(
      asyncIterable([
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'The flow looks good.' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 5, output_tokens: 4 } },
      ]),
    );
    const flowsService = {
      getById: (_orgId: string, flowId: string) => Promise.resolve({ id: flowId, flowVersionId: 'v1', data: { nodes: [{ id: 'n1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'x' } }], edges: [] }, basedOnTemplateId: null }),
      graphsSavedSince: () => Promise.resolve([]),
      graphOfVersion: () => Promise.resolve(null),
      currentVersion: () => Promise.resolve(null),
      updateData: jest.fn().mockResolvedValue({ flowVersionId: 'v2', triggerSecrets: [] }),
      publish: jest.fn().mockResolvedValue({ publishedVersionId: 'v1', publishedVersionNumber: 1, publishedAt: new Date() }),
    };
    const svc2 = new AssistService(
      repos.conv as unknown as Repository<AssistConversation>,
      repos.conv as unknown as Repository<AssistConversation>,
      repos.msg as unknown as Repository<AssistMessage>,
      repos.msg as unknown as Repository<AssistMessage>,
      eventEmitter as unknown as KFEventEmitterV2,
      new CostCalculatorService(makeCache()),
      new CanvasSummaryService(),
      fakeFlowTemplateContext(),
      new AssistStreamService(),
      flowsService,
      fakeTemplatesService(),
      {} as unknown as SecretRefsServiceP,
      { listManifests: () => [] },
      {} as unknown as ComponentAIMetadataServiceP,
      {} as unknown as ConnectorInstanceServiceP,
      defaultOkUserResolver,
      {} as unknown as ConnectorRegistryServiceP,
      {
        reserve: jest.fn().mockResolvedValue({ reservationId: null, warningTriggered: false }),
        release: jest.fn().mockResolvedValue(undefined),
        assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
        // Every turn now reserves regardless of funding source (bryced ruling
        // 2026-08-06) — these generic helper mocks don't exercise the credit
        // gate itself, so a fail-open null-id response keeps them on the same
        // "proceeds normally, falls back to the read-only check" path they took
        // before the hoist.
        reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: null }),
        releaseCredits: jest.fn().mockResolvedValue(undefined),
      } as unknown as BudgetGate,
      fakeUserService(AUTHORIZED_ASSIST_PERMS),
      null as unknown as RunsEnqueueService,
      null as unknown as RunsQueryService,
      null as unknown as RunsRerunService,
      null as unknown as RunsCancelService,
      null as unknown as RunInspectorService,
      fakeAssistUndoService(),
      fakeAssistCompaction(),
      nullOrgConfigRead,
      fakeOrgTitleService(),
      fakeUsageRecorder(),
      fakeCreditHeartbeat().asService,
      freeTurnLock,
    );
    spyBuildClient(svc2, anthropicMock);
    const sink = fakeSink();
    const before = events.length;
    await svc2.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'how does this flow look?' }, sink);
    // No graph change → no version mint, no mutation event.
    expect(flowsService.updateData).not.toHaveBeenCalled();
    expect(events.slice(before).find((e) => e.name === ASSIST_EVENTS.FLOW_MUTATED)).toBeFalsy();
  });

  it('suspends on request_user_input (deferred result)', async () => {
    anthropicMock.messages.stream.mockReturnValueOnce(
      asyncIterable([
        {
          type: 'content_block_start',
          content_block: {
            type: 'tool_use',
            id: 'tu-1',
            name: AssistToolNameENUM.REQUEST_USER_INPUT,
            input: { fields: [{ name: 'apiKey', label: 'API Key', kind: 'secret', required: true }] },
          },
        },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 200, output_tokens: 50, cache_creation_input_tokens: 25, cache_read_input_tokens: 0 } },
      ]),
    );
    const sink = fakeSink();
    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'connect to slack' }, sink);
    const formPrompt = sink.events.find((e) => e.type === 'form-prompt');
    expect(formPrompt).toBeTruthy();
    expect(sink.events.at(-1)?.type).toBe('done');
    // The persisted assistant message should include a form-prompt block.
    const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    expect(assistantMsg).toBeTruthy();
    const persistedBlocks = assistantMsg?.blocks as Array<{ kind: string }>;
    expect(persistedBlocks.find((b) => b.kind === 'form-prompt')).toBeTruthy();
    expect(assistantMsg).toMatchObject({ inputTokens: 200, outputTokens: 50, cacheCreationTokens: 25, cacheReadTokens: 0 });
  });

  it('threads request_user_input vendor through the persisted form-prompt block on suspend (credential guide link)', async () => {
    anthropicMock.messages.stream.mockReturnValueOnce(
      asyncIterable([
        {
          type: 'content_block_start',
          content_block: {
            type: 'tool_use',
            id: 'tu-1',
            name: AssistToolNameENUM.REQUEST_USER_INPUT,
            input: { vendor: 'adp', fields: [{ name: 'clientId', label: 'Client ID', kind: 'secret', required: true }] },
          },
        },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 200, output_tokens: 50, cache_creation_input_tokens: 25, cache_read_input_tokens: 0 } },
      ]),
    );
    const sink = fakeSink();
    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'connect to adp' }, sink);
    const formPrompt = sink.events.find((e) => e.type === 'form-prompt') as { form: { vendor?: string } } | undefined;
    expect(formPrompt?.form.vendor).toBe('adp');
    // The persisted (reload-time) form-prompt block must carry vendor too — it's
    // reconstructed independently from the parsed tool input, not from the SSE event.
    const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    const persistedBlocks = assistantMsg?.blocks as Array<{ kind: string; form?: { vendor?: string } }>;
    const persistedFormPrompt = persistedBlocks.find((b) => b.kind === 'form-prompt');
    expect(persistedFormPrompt?.form?.vendor).toBe('adp');
  });

  describe('redactSecretValues field-kind-aware (ASMISC-15)', () => {
    it('passes through short strings (≤32 chars) unchanged', async () => {
      // 32-char string must NOT be redacted
      anthropicMock.messages.stream.mockReturnValueOnce(
        asyncIterable([
          {
            type: 'content_block_start',
            content_block: {
              type: 'tool_use',
              id: 'tu-rdt-1',
              name: AssistToolNameENUM.REQUEST_USER_INPUT,
              input: { fields: [{ name: 'label', label: 'Label', kind: 'text', required: false }] },
            },
          },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } },
        ]),
      );
      const sink1 = fakeSink();
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'set label' }, sink1);
      const fp = sink1.events.find((e) => e.type === 'form-prompt') as { callId: string } | undefined;

      anthropicMock.messages.stream.mockReturnValueOnce(
        asyncIterable([
          { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Done' } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 3 } },
        ]),
      );
      const sink2 = fakeSink();
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { formSubmission: { callId: fp!.callId, values: { label: 'A'.repeat(32) } } }, sink2);
      const echo = sink2.events.find((e) => e.type === 'form-submission') as { values: Record<string, unknown> } | undefined;
      expect(echo!.values.label).toBe('A'.repeat(32));
    });

    it('redacts strings longer than 32 chars', async () => {
      anthropicMock.messages.stream.mockReturnValueOnce(
        asyncIterable([
          {
            type: 'content_block_start',
            content_block: {
              type: 'tool_use',
              id: 'tu-rdt-2',
              name: AssistToolNameENUM.REQUEST_USER_INPUT,
              input: { fields: [{ name: 'apiKey', label: 'API Key', kind: 'secret', required: true }] },
            },
          },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } },
        ]),
      );
      const sink1 = fakeSink();
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'connect slack' }, sink1);
      const fp = sink1.events.find((e) => e.type === 'form-prompt') as { callId: string } | undefined;

      anthropicMock.messages.stream.mockReturnValueOnce(
        asyncIterable([
          { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Done' } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 3 } },
        ]),
      );
      const sink2 = fakeSink();
      // Simulate a misbehaving client that sends a raw 40-char API key string
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { formSubmission: { callId: fp!.callId, values: { apiKey: 'sk_live_' + 'X'.repeat(32) } } }, sink2);
      const echo = sink2.events.find((e) => e.type === 'form-submission') as { values: Record<string, unknown> } | undefined;
      expect(echo!.values.apiKey).toBe('[REDACTED]');
    });

    it('keys the form-submission echo by the persisted TOOL message id, NOT the conversationId', async () => {
      // Regression: a resume emits this echo as the FIRST event of the stream. The
      // web's ensureInflight sticks to that first messageId, so if it is the
      // conversationId, the FOLLOWING credential form-prompt inherits it and every
      // secret-from-form POST 404s ("message not found"). The echo MUST carry the
      // persisted TOOL-message id.
      anthropicMock.messages.stream.mockReturnValueOnce(
        asyncIterable([
          {
            type: 'content_block_start',
            content_block: { type: 'tool_use', id: 'tu-echo-1', name: AssistToolNameENUM.REQUEST_USER_INPUT, input: { fields: [{ name: 'label', label: 'Label', kind: 'text', required: false }] } },
          },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } },
        ]),
      );
      const sink1 = fakeSink();
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'ask me' }, sink1);
      const fp = sink1.events.find((e) => e.type === 'form-prompt') as { callId: string } | undefined;

      anthropicMock.messages.stream.mockReturnValueOnce(
        asyncIterable([
          { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Done' } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 3 } },
        ]),
      );
      const sink2 = fakeSink();
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { formSubmission: { callId: fp!.callId, values: { label: 'hi' } } }, sink2);

      const echo = sink2.events.find((e) => e.type === 'form-submission') as { messageId: string } | undefined;
      const toolMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.TOOL && (m.blocks as Array<{ kind: string }>).some((b) => b.kind === 'form-submission'));
      expect(toolMsg).toBeDefined();
      expect(echo!.messageId).toBe(toolMsg!.id);
      // And it must NOT be a conversation id (the bug).
      expect(repos.conversations.some((c) => c.id === echo!.messageId)).toBe(false);
    });

    // ASMISC-15: a LONG but NON-SECRET free-text answer must survive — the old
    // 32-char threshold would have over-redacted it.
    it('passes through a >32-char NON-secret free-text answer (no over-redaction)', async () => {
      anthropicMock.messages.stream.mockReturnValueOnce(
        asyncIterable([
          {
            type: 'content_block_start',
            content_block: {
              type: 'tool_use',
              id: 'tu-rdt-3',
              name: AssistToolNameENUM.REQUEST_USER_INPUT,
              input: { fields: [{ name: 'channel', label: 'Channel', kind: 'text', required: true }] },
            },
          },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } },
        ]),
      );
      const sink1 = fakeSink();
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'pick a channel' }, sink1);
      const fp = sink1.events.find((e) => e.type === 'form-prompt') as { callId: string } | undefined;

      anthropicMock.messages.stream.mockReturnValueOnce(
        asyncIterable([
          { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Done' } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 3 } },
        ]),
      );
      const sink2 = fakeSink();
      const longChannel = '#very-long-channel-name-that-exceeds-thirty-two-chars';
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { formSubmission: { callId: fp!.callId, values: { channel: longChannel } } }, sink2);
      const echo = sink2.events.find((e) => e.type === 'form-submission') as { values: Record<string, unknown> } | undefined;
      // kind:'text' field, value not secret-shaped → survives unredacted.
      expect(echo!.values.channel).toBe(longChannel);
    });

    // ASMISC-15: a kind:'secret' field is redacted regardless of length —
    // even a SHORT secret value (where the old length threshold would have let
    // it through).
    it('redacts a kind:secret field even when the value is short (≤32 chars)', async () => {
      anthropicMock.messages.stream.mockReturnValueOnce(
        asyncIterable([
          {
            type: 'content_block_start',
            content_block: {
              type: 'tool_use',
              id: 'tu-rdt-4',
              name: AssistToolNameENUM.REQUEST_USER_INPUT,
              input: { fields: [{ name: 'pin', label: 'PIN', kind: 'secret', required: true }] },
            },
          },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } },
        ]),
      );
      const sink1 = fakeSink();
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'enter pin' }, sink1);
      const fp = sink1.events.find((e) => e.type === 'form-prompt') as { callId: string } | undefined;

      anthropicMock.messages.stream.mockReturnValueOnce(
        asyncIterable([
          { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Done' } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 3 } },
        ]),
      );
      const sink2 = fakeSink();
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { formSubmission: { callId: fp!.callId, values: { pin: 'short123' } } }, sink2);
      const echo = sink2.events.find((e) => e.type === 'form-submission') as { values: Record<string, unknown> } | undefined;
      expect(echo!.values.pin).toBe('[REDACTED]');
    });
  });

  describe('tool-call arg redaction (P0.1)', () => {
    it('redacts a secret-shaped value in a create_connector_instance tool input BEFORE emit and persist', async () => {
      const SECRET = 'sk_' + 'live_4eC39HqLyjWDarjtT1zdp7dc';
      anthropicMock.messages.stream.mockReturnValueOnce(
        asyncIterable([
          {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'tool_use',
              id: 'tu-leak',
              name: AssistToolNameENUM.CREATE_CONNECTOR_INSTANCE,
              input: { connectorId: '11111111-1111-1111-1111-111111111111', name: 'My Stripe', credsJson: { apiKey: SECRET } },
            },
          },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 5, output_tokens: 2 } },
        ]),
      );
      // The create_connector_instance handler rejects the raw secret (a
      // tool_error that keeps the turn alive), so the dispatch loop calls
      // Anthropic again — provide a final-text turn so sendUserMessage resolves.
      anthropicMock.messages.stream.mockReturnValueOnce(
        asyncIterable([
          { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Let me collect that securely.' } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 3, output_tokens: 2 } },
        ]),
      );
      const sink = fakeSink();
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'connect stripe' }, sink);

      // (1) The secret must NOT appear in any SSE event streamed to the browser.
      const toolCallEvent = sink.events.find((e) => e.type === 'tool-call') as { args: { credsJson?: Record<string, unknown> } } | undefined;
      expect(toolCallEvent).toBeTruthy();
      expect(toolCallEvent!.args.credsJson?.apiKey).toBe('[REDACTED]');
      expect(JSON.stringify(sink.events)).not.toContain(SECRET);

      // (2) The secret must NOT appear in the persisted assistant message blocks.
      const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
      const toolCallBlock = (assistantMsg?.blocks as Array<{ kind: string; args?: { credsJson?: Record<string, unknown> } }>).find((b) => b.kind === 'tool-call');
      expect(toolCallBlock?.args?.credsJson?.apiKey).toBe('[REDACTED]');
      expect(JSON.stringify(assistantMsg?.blocks)).not.toContain(SECRET);
    });

    it('redacts key-based bypass cases: sk-ant-api03 token, plain password, and numeric authToken (P0.1 Phase 2)', async () => {
      // These three values bypass Phase 1's value-only detector:
      // — sk-ant-api03-… matches no PATTERNS regex
      // — password: 'hunter2' is too short and not regex-matched
      // — authToken: 12345 is non-string; looksLikeSecret returns false for non-strings
      const SK_ANT = 'sk-ant-api03-EXAMPLE0000000000000000000000000000000000000000000';
      const PASSWORD = 'hunter2';
      const AUTH_TOKEN = 12345;

      anthropicMock.messages.stream.mockReturnValueOnce(
        asyncIterable([
          {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'tool_use',
              id: 'tu-bypass',
              name: AssistToolNameENUM.CREATE_CONNECTOR_INSTANCE,
              input: {
                connectorId: '11111111-1111-1111-1111-111111111111',
                name: 'My Service',
                credsJson: { apiKey: SK_ANT, password: PASSWORD, authToken: AUTH_TOKEN },
              },
            },
          },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 5, output_tokens: 2 } },
        ]),
      );
      // Handler throws on the key-based secret detection; second turn provides final text.
      anthropicMock.messages.stream.mockReturnValueOnce(
        asyncIterable([
          { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Let me collect those securely.' } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 3, output_tokens: 2 } },
        ]),
      );

      const sink = fakeSink();
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'connect service' }, sink);

      // All three bypass values must be redacted in SSE events
      const toolCallEvent = sink.events.find((e) => e.type === 'tool-call') as { args: { credsJson?: Record<string, unknown> } } | undefined;
      expect(toolCallEvent).toBeTruthy();
      const credsJson = toolCallEvent!.args.credsJson!;
      expect(credsJson.apiKey).toBe('[REDACTED]');
      expect(credsJson.password).toBe('[REDACTED]');
      expect(credsJson.authToken).toBe('[REDACTED]');
      expect(JSON.stringify(sink.events)).not.toContain(SK_ANT);
      expect(JSON.stringify(sink.events)).not.toContain(PASSWORD);

      // All three must be redacted in persisted blocks
      const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
      const toolCallBlock = (assistantMsg?.blocks as Array<{ kind: string; args?: { credsJson?: Record<string, unknown> } }>).find((b) => b.kind === 'tool-call');
      const persistedCredsJson = toolCallBlock?.args?.credsJson ?? {};
      expect(persistedCredsJson.apiKey).toBe('[REDACTED]');
      expect(persistedCredsJson.password).toBe('[REDACTED]');
      expect(persistedCredsJson.authToken).toBe('[REDACTED]');
      expect(JSON.stringify(assistantMsg?.blocks)).not.toContain(SK_ANT);
      expect(JSON.stringify(assistantMsg?.blocks)).not.toContain(PASSWORD);
    });
  });

  it('resumes on formSubmission, redacting secrets to { variableName } in echo', async () => {
    // First turn — issue form-prompt
    anthropicMock.messages.stream.mockReturnValueOnce(
      asyncIterable([
        {
          type: 'content_block_start',
          content_block: {
            type: 'tool_use',
            id: 'tu-1',
            name: AssistToolNameENUM.REQUEST_USER_INPUT,
            input: { fields: [{ name: 'apiKey', label: 'API Key', kind: 'secret', required: true }] },
          },
        },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 100, output_tokens: 10 } },
      ]),
    );
    const sink1 = fakeSink();
    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'use slack' }, sink1);
    const formPrompt = sink1.events.find((e) => e.type === 'form-prompt') as { type: 'form-prompt'; callId: string } | undefined;
    expect(formPrompt).toBeTruthy();

    // Second turn — submit form (with secret already swapped to variableName by frontend)
    anthropicMock.messages.stream.mockReturnValueOnce(
      asyncIterable([
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Got it!' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 150, output_tokens: 5 } },
      ]),
    );
    const sink2 = fakeSink();
    await svc.sendUserMessage(
      'org-1',
      'flow-1',
      'user-1',
      {
        formSubmission: {
          callId: formPrompt!.callId,
          values: { apiKey: { variableName: 'KF_VAR_apiKey_xyz' } },
        },
      },
      sink2,
    );
    const echo = sink2.events.find((e) => e.type === 'form-submission') as { type: 'form-submission'; values: Record<string, unknown> } | undefined;
    expect(echo).toBeTruthy();
    expect(echo!.values.apiKey).toEqual({ variableName: 'KF_VAR_apiKey_xyz' });
  });

  it('T3: passes all messages through maybeCompact before sending to Anthropic (no hard slice)', async () => {
    // T3: the old HISTORY_HARD_CAP slice is replaced by maybeCompact. The mock
    // returns verbatimMessages unchanged, so all messages reach Anthropic.
    // This test verifies that compaction (not a hard cap) now owns message limiting,
    // and that maybeCompact is invoked exactly once per turn.
    const convRow = await repos.conv.save({
      id: 'conv-cap-test',
      organizationId: 'org-cap',
      flowId: 'flow-cap',
      createdByUserId: 'user-1',
      greeted: false,
      archived: false,
    });

    for (let i = 0; i < 45; i++) {
      await repos.msg.save({
        id: `cap-msg-${i}`,
        conversationId: convRow.id,
        organizationId: 'org-cap',
        role: AssistMessageRoleENUM.USER,
        blocks: [{ kind: 'text', text: `message ${i}` }],
        inputTokens: null,
        outputTokens: null,
        costUsd: null,
        modelId: null,
      });
    }

    anthropicMock.messages.stream.mockReturnValueOnce(
      asyncIterable([
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } },
      ]),
    );
    const msg = repos.msg as unknown as {
      update: (where: { id: string }, partial: Record<string, unknown>) => Promise<unknown>;
    };
    msg.update ??= (where, partial) => {
      const row = repos.messages.find((m) => m.id === where.id);
      if (row) Object.assign(row, partial);
      return Promise.resolve({ affected: row ? 1 : 0 });
    };

    const sink = fakeSink();
    (svc as unknown as { userService: UserService }).userService = fakeUserService([{ organizationId: 'org-cap', permissions: [PermissionENUM.FLOW_EDIT] }]);
    await svc.sendUserMessage('org-cap', 'flow-cap', 'user-1', { text: 'hi' }, sink);

    // maybeCompact was called exactly once (the mock returns msgs unchanged).
    const maybeCompactMock = assistCompactionMock.maybeCompact as jest.Mock;
    expect(maybeCompactMock).toHaveBeenCalledTimes(1);
    expect(sink.events.at(-1)?.type).toBe('done');
  });

  it('(c) exits gracefully and warns when dispatch loop hits MAX_DISPATCH_LOOPS cap (16 after B1 raise)', async () => {
    // Mock Anthropic to ALWAYS return a tool_use with no final text. The loop
    // cap (16 after B1 raise from 12) should terminate the turn cleanly rather than
    // looping forever. The last-iteration check emits a WARN log and
    // finalizeAssistantMessage closes with done. We also verify no crash occurs.
    const toolCallEvent = asyncIterable([
      {
        type: 'content_block_start',
        content_block: {
          type: 'tool_use',
          id: 'tu-loop',
          name: AssistToolNameENUM.LIST_CATEGORIES,
          input: {},
        },
      },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    // Mock 16 iterations all returning a tool call (B1: raised from 12 to 16)
    for (let i = 0; i < 16; i++) {
      anthropicMock.messages.stream.mockReturnValueOnce(toolCallEvent);
    }

    const loggerWarnSpy = jest.spyOn((svc as unknown as { logger: { warn: jest.Mock } }).logger, 'warn');

    const sink = fakeSink();
    await expect(svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'loop forever' }, sink)).resolves.toBeUndefined();

    // 16 Anthropic calls, not 12 — B1 raises the ceiling.
    expect(anthropicMock.messages.stream).toHaveBeenCalledTimes(16);
    expect(loggerWarnSpy).toHaveBeenCalledWith(expect.stringContaining('dispatch loop cap hit'), expect.any(Object));
    expect(sink.events.at(-1)?.type).toBe('done');
    loggerWarnSpy.mockRestore();
  });

  it('defaults cache token totals to 0 when Anthropic omits them', async () => {
    anthropicMock.messages.stream.mockReturnValueOnce(
      asyncIterable([
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'No cache here.' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 50, output_tokens: 10 } },
      ]),
    );
    const sink = fakeSink();
    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi no cache' }, sink);
    const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    expect(assistantMsg).toMatchObject({ inputTokens: 50, outputTokens: 10, cacheCreationTokens: 0, cacheReadTokens: 0 });
    const usageEvent = sink.events.find((e) => e.type === 'usage');
    expect(usageEvent).toMatchObject({ type: 'usage', inputTokens: 50, outputTokens: 10, cacheCreationTokens: 0, cacheReadTokens: 0 });
  });

  describe('isError contract (svc-B)', () => {
    function streamFrom(events: unknown[]): AsyncIterable<unknown> {
      return (async function* () {
        for (const e of events) {
          await Promise.resolve();
          yield e;
        }
      })();
    }
    // Faithful copy of the beforeEach constructor (svc.service.spec lines 727-755)
    // with two override points. Creates its own fail-open BudgetGate (the
    // beforeEach one is a const local, not in scope here).
    function makeSvc(over: { perms?: UserPermissionEntryDTO[]; runInspector?: RunInspectorService } = {}): AssistServiceType {
      const budgetGate = {
        reserve: jest.fn().mockResolvedValue({ reservationId: null, warningTriggered: false }),
        release: jest.fn().mockResolvedValue(undefined),
        assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
        // Every turn now reserves regardless of funding source (bryced ruling
        // 2026-08-06) — these generic helper mocks don't exercise the credit
        // gate itself, so a fail-open null-id response keeps them on the same
        // "proceeds normally, falls back to the read-only check" path they took
        // before the hoist.
        reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: null }),
        releaseCredits: jest.fn().mockResolvedValue(undefined),
      } as unknown as BudgetGate;
      const s = new AssistService(
        repos.conv as unknown as Repository<AssistConversation>,
        repos.conv as unknown as Repository<AssistConversation>,
        repos.msg as unknown as Repository<AssistMessage>,
        repos.msg as unknown as Repository<AssistMessage>,
        eventEmitter as unknown as KFEventEmitterV2,
        new CostCalculatorService(makeCache()),
        new CanvasSummaryService(),
        fakeFlowTemplateContext(),
        new AssistStreamService(),
        fakeFlowsService(),
        fakeTemplatesService(),
        {} as unknown as SecretRefsServiceP,
        { listManifests: () => [] },
        {} as unknown as ComponentAIMetadataServiceP,
        {} as unknown as ConnectorInstanceServiceP,
        defaultOkUserResolver,
        {} as unknown as ConnectorRegistryServiceP,
        budgetGate,
        fakeUserService(over.perms ?? AUTHORIZED_ASSIST_PERMS),
        null as unknown as RunsEnqueueService,
        null as unknown as RunsQueryService,
        null as unknown as RunsRerunService,
        null as unknown as RunsCancelService,
        over.runInspector ?? (null as unknown as RunInspectorService),
        assistUndoMock,
        assistCompactionMock,
        nullOrgConfigRead,
        fakeOrgTitleService(),
        fakeUsageRecorder(),
        fakeCreditHeartbeat().asService,
        freeTurnLock,
      );
      spyBuildClient(s, anthropicMock);
      return s;
    }
    function lastAssistantBlocks(): Array<{ kind: string; isError?: boolean; result?: unknown }> {
      const m = repos.messages.filter((r) => (r.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT).at(-1);
      return (m?.blocks ?? []) as Array<{ kind: string; isError?: boolean; result?: unknown }>;
    }
    // One tool_use iteration, then a final-text iteration so the turn closes.
    function toolUseThenText(toolName: string, input: unknown) {
      anthropicMock.messages.stream
        .mockReturnValueOnce(
          streamFrom([
            { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu-b1', name: toolName, input } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 1, output_tokens: 1 } },
          ]),
        )
        .mockReturnValueOnce(
          streamFrom([
            { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 1, output_tokens: 1 } },
          ]),
        );
    }

    it('permission-denied failure marks the tool-result block AND event isError:true', async () => {
      // Empty per-turn perms → the FLOW_READ-gated get_run_status is denied before
      // its handler runs (so the null runsQuery is never touched).
      // Permission check runs before schema validation, so any string arg works here.
      const denySvc = makeSvc({ perms: [{ organizationId: 'org-1', permissions: [PermissionENUM.FLOW_EDIT] }] });
      toolUseThenText(AssistToolNameENUM.GET_RUN_STATUS, { flowRunId: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11' });
      const sink = fakeSink();
      await denySvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'status' }, sink);

      const trBlock = lastAssistantBlocks().find((b) => b.kind === 'tool-result');
      expect(trBlock?.isError).toBe(true);
      const trEvent = sink.events.find((e) => e.type === 'tool-result') as { isError?: boolean } | undefined;
      expect(trEvent?.isError).toBe(true);
    });

    it('get_run_error success is NOT a failure and keeps its error DATA intact (regression)', async () => {
      // A successful tool whose payload legitimately contains `error`. Proves both
      // "success ⇒ isError falsy" and the reported bug is fixed.
      const riMock = { getError: jest.fn().mockResolvedValue({ error: { code: 'ENGINE_VERTEX_FAILED', message: 'boom' } }) } as unknown as RunInspectorService;
      const riSvc = makeSvc({ runInspector: riMock });
      toolUseThenText(AssistToolNameENUM.GET_RUN_ERROR, { flowRunId: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11' });
      const sink = fakeSink();
      await riSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'why did it fail' }, sink);

      const trBlock = lastAssistantBlocks().find((b) => b.kind === 'tool-result');
      expect(trBlock?.isError ?? false).toBe(false); // success, not a failure
      expect(trBlock?.result).toEqual({ error: { code: 'ENGINE_VERTEX_FAILED', message: 'boom' } }); // data intact
      const trEvent = sink.events.find((e) => e.type === 'tool-result') as { isError?: boolean } | undefined;
      expect(trEvent?.isError ?? false).toBe(false);
    });

    it('redacts a secret echoed inside a FAILED tool error message (handler-throw)', async () => {
      // A tool handler that throws with a secret embedded in the message must not
      // leak that secret into the persisted failure payload (browser reload +
      // Anthropic replay both read this block).
      const secret = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV0123';
      const riMock = { getError: jest.fn().mockRejectedValue(new Error(`upstream rejected token ${secret}`)) } as unknown as RunInspectorService;
      const riSvc = makeSvc({ runInspector: riMock });
      toolUseThenText(AssistToolNameENUM.GET_RUN_ERROR, { flowRunId: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11' });
      const sink = fakeSink();
      await riSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'why did it fail' }, sink);

      const trBlock = lastAssistantBlocks().find((b) => b.kind === 'tool-result');
      expect(trBlock?.isError).toBe(true);
      const message = (trBlock?.result as { error: { message: string } }).error.message;
      expect(message).not.toContain(secret);
      expect(message).toContain('[REDACTED]');
    });

    it.each([
      ['whose handler throws', AssistToolNameENUM.GET_RUN_ERROR, 'tool_error'],
      ['that does not exist', 'no_such_tool', 'unknown_tool'],
    ])('tells the browser the result of a tool %s, the same as it stores (svc-012-02)', async (_, name, code) => {
      const riSvc = makeSvc({ runInspector: { getError: jest.fn().mockRejectedValue(new Error('gone')) } as unknown as RunInspectorService });
      toolUseThenText(name, { flowRunId: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11' });
      const sink = fakeSink();
      await riSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'why did it fail' }, sink);

      const stored = lastAssistantBlocks().find((b) => b.kind === 'tool-result');
      expect(stored?.result).toMatchObject({ error: { code } });
      expect(sink.events.filter((e) => e.type === 'tool-result')).toEqual([expect.objectContaining({ callId: 'tu-b1', result: stored?.result, isError: true })]);
    });
  });

  describe('F5 settle-retry (flow-surface prose-question nudge)', () => {
    // A single-text-block stream that settles immediately (no tool calls).
    function textOnlyStream(text: string, usage = { input_tokens: 10, output_tokens: 5 }) {
      return asyncIterable([
        { type: 'content_block_delta', delta: { type: 'text_delta', text } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage },
      ]);
    }
    type StreamMsg = { role: string; content: unknown };
    function streamCallMessages(callIndex: number): StreamMsg[] {
      const call = anthropicMock.messages.stream.mock.calls[callIndex] as [{ messages: StreamMsg[] }];
      return call[0].messages;
    }

    it('(1) fires once on a flow-surface prose-question settle; re-emission stands; nudge is transient', async () => {
      anthropicMock.messages.stream.mockReturnValueOnce(textOnlyStream('Sure — which URL should I call?')).mockReturnValueOnce(textOnlyStream('All set.'));
      const sink = fakeSink();
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'wire up the webhook' }, sink);

      // Provider called exactly twice: the settle-retry re-drove one more loop.
      expect(anthropicMock.messages.stream).toHaveBeenCalledTimes(2);

      // The 2nd call's messages must carry the question text (as an assistant
      // turn) AND the nudge text (as a user turn) — proves the injection shape.
      const secondCallMessages = streamCallMessages(1);
      const assistantQuestionTurn = secondCallMessages.find((m) => m.role === 'assistant' && JSON.stringify(m.content).includes('which URL should I call'));
      expect(assistantQuestionTurn).toBeTruthy();
      const nudgeTurn = secondCallMessages.find((m) => m.role === 'user' && JSON.stringify(m.content).includes('System note:'));
      expect(nudgeTurn).toBeTruthy();

      // Final persisted blocks carry BOTH text blocks (question + follow-up) —
      // this is accepted UX, not deduped.
      const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
      const persistedBlocks = (assistantMsg?.blocks ?? []) as Array<{ kind: string; text?: string }>;
      const textBlocks = persistedBlocks.filter((b) => b.kind === 'text');
      expect(textBlocks).toHaveLength(2);
      expect(textBlocks.map((b) => b.text)).toEqual(['Sure — which URL should I call?', 'All set.']);

      // Transience proof: the nudge is NEVER persisted (no block, and by
      // extension no SSE emit — persistence is sourced from the same `blocks`
      // array the SSE stream mirrors).
      expect(persistedBlocks.some((b) => JSON.stringify(b).includes('System note:'))).toBe(false);
      expect(sink.events.some((e) => JSON.stringify(e).includes('System note:'))).toBe(false);

      // finalize called exactly once: exactly one assistant row persisted, one `done` SSE event.
      expect(repos.messages.filter((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT)).toHaveLength(1);
      expect(sink.events.filter((e) => e.type === 'done')).toHaveLength(1);
    });

    it('(2) one-shot: a second interrogative settle is NOT nudged again', async () => {
      anthropicMock.messages.stream.mockReturnValueOnce(textOnlyStream('Which environment — staging or prod?')).mockReturnValueOnce(textOnlyStream('Anything else — want me to proceed?'));
      const sink = fakeSink();
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'deploy it' }, sink);
      expect(anthropicMock.messages.stream).toHaveBeenCalledTimes(2);
      const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
      const persistedBlocks = (assistantMsg?.blocks ?? []) as Array<{ kind: string }>;
      expect(persistedBlocks.filter((b) => b.kind === 'text')).toHaveLength(2);
      expect(sink.events.filter((e) => e.type === 'done')).toHaveLength(1);
    });

    it('(3) form path wins: a subsequent request_user_input after a nudge still suspends normally', async () => {
      anthropicMock.messages.stream.mockReturnValueOnce(textOnlyStream('What API key should I use?')).mockReturnValueOnce(
        asyncIterable([
          {
            type: 'content_block_start',
            content_block: {
              type: 'tool_use',
              id: 'tu-f5-form',
              name: AssistToolNameENUM.REQUEST_USER_INPUT,
              input: { fields: [{ name: 'apiKey', label: 'API Key', kind: 'secret', required: true }] },
            },
          },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 5, output_tokens: 5 } },
        ]),
      );
      const sink = fakeSink();
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'connect to ADP' }, sink);
      expect(anthropicMock.messages.stream).toHaveBeenCalledTimes(2);
      expect(sink.events.find((e) => e.type === 'form-prompt')).toBeTruthy();
      expect(sink.events.at(-1)?.type).toBe('done');
      const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
      const persistedBlocks = (assistantMsg?.blocks ?? []) as Array<{ kind: string }>;
      expect(persistedBlocks.find((b) => b.kind === 'form-prompt')).toBeTruthy();
    });

    it('(4) negative — a declarative settle (no trailing "?") never nudges', async () => {
      anthropicMock.messages.stream.mockReturnValueOnce(textOnlyStream('Flow is ready.'));
      const sink = fakeSink();
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'build it' }, sink);
      expect(anthropicMock.messages.stream).toHaveBeenCalledTimes(1);
      const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
      const persistedBlocks = (assistantMsg?.blocks ?? []) as Array<{ kind: string }>;
      expect(persistedBlocks.filter((b) => b.kind === 'text')).toHaveLength(1);
    });

    it('(5) negative — org surface never nudges even on an interrogative settle', async () => {
      anthropicMock.messages.stream.mockReturnValueOnce(textOnlyStream('Which org should I look at?'));
      const sink = fakeSink();
      await svc.sendOrgUserMessage('org-1', 'user-1', { text: 'list runs' }, sink);
      expect(anthropicMock.messages.stream).toHaveBeenCalledTimes(1);
    });

    it('(6) markdown tolerance: a markdown-adorned trailing question still fires the nudge', async () => {
      anthropicMock.messages.stream.mockReturnValueOnce(textOnlyStream('**…which channel?**')).mockReturnValueOnce(textOnlyStream('Done.'));
      const sink = fakeSink();
      await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'post to slack' }, sink);
      expect(anthropicMock.messages.stream).toHaveBeenCalledTimes(2);
      const secondCallMessages = streamCallMessages(1);
      expect(secondCallMessages.some((m) => m.role === 'user' && JSON.stringify(m.content).includes('System note:'))).toBe(true);
    });
  });
});

describe('endsInterrogative (F5 unit rows)', () => {
  it('empty string → false', () => {
    expect(endsInterrogative('')).toBe(false);
  });

  it('multi-line text with a mid-text question but a declarative last line → false', () => {
    const text = 'Which URL should I use?\nActually, never mind — I will use the default.';
    expect(endsInterrogative(text)).toBe(false);
  });
});

// FLOWIO-TYPES review: the stamp-time gate 422s a flow SAVE on an unknown field
// type, and this string is what Assist (and the user) see when that happens — a
// bare code makes the retry a guess, so the legal vocabulary rides along.
describe('describeFlowPersistError — FLOW_INTERFACE_INVALID_FIELD_TYPE is self-correcting', () => {
  const err = (errors: Array<{ code: string; componentId?: string }>) => ({ response: { message: 'Flow interface invalid', errors } });

  it('appends the allowed type vocabulary when an invalid-field-type error is present', () => {
    const msg = describeFlowPersistError(err([{ code: 'FLOW_INTERFACE_INVALID_FIELD_TYPE' }]));
    expect(msg).toContain('FLOW_INTERFACE_INVALID_FIELD_TYPE');
    expect(msg).toContain(FLOW_IO_TYPE_VOCABULARY_HINT);
    expect(msg).toMatch(/STRING, NUMBER, BOOLEAN, OBJECT, ARRAY, ENUM/);
  });

  it('appends it once even when the code appears alongside other codes', () => {
    const msg = describeFlowPersistError(err([{ code: 'FLOW_INTERFACE_DUPLICATE_FIELD' }, { code: 'FLOW_INTERFACE_INVALID_FIELD_TYPE' }]));
    expect(msg.split('To fix:')).toHaveLength(2);
  });

  it('does not append it for unrelated persist errors', () => {
    const msg = describeFlowPersistError(err([{ code: 'MISSING_REQUIRED_INPUT', componentId: 'slack.send_message' }]));
    expect(msg).toContain('MISSING_REQUIRED_INPUT (slack.send_message)');
    expect(msg).not.toContain(FLOW_IO_TYPE_VOCABULARY_HINT);
  });

  it('falls back to the generic transient line when the error carries no errors[]', () => {
    expect(describeFlowPersistError(new Error('boom'))).toMatch(/transient error/);
  });
});

// ─── outputSchema dispatch validation ────────────────────────────────────────
//
// The tool registry is controlled via `assistToolsOverride` (declared at module
// scope above). Setting it before a resetModules + re-import causes the mock
// factory's getter to return the fake tools when the SUT is freshly loaded.
// After the describe block, the override is cleared so other suites continue
// to use the real registry (override === null → falls back to actual.ASSIST_TOOLS).

describe('AssistService — outputSchema dispatch validation', () => {
  const badOutputSchema = z.object({ requiredButMissing: z.string() });
  const fakeRegistryTools: RegistryTools = [
    {
      name: AssistToolNameENUM.LIST_CATEGORIES,
      description: 'test',
      inputSchema: z.object({}),
      outputSchema: badOutputSchema, // won't match real handler return { categories: [] }
      mcpReadOnly: false,
      surfaces: ['flow'] as const,
      requiredPermissions: PermissionENUM.FLOW_READ, // SVC-SEC-154: the dispatcher now fails closed on empty perms
      handler: () => Promise.resolve({ categories: [] }), // returns { categories } not { requiredButMissing }
    },
  ];

  beforeAll(() => {
    assistToolsOverride = fakeRegistryTools;
  });

  afterAll(() => {
    // Clear override so subsequent suites use the real registry.
    assistToolsOverride = null;
    jest.resetModules();
  });

  it('surfaces tool_output_invalid when handler returns wrong shape', async () => {
    // resetModules + re-import causes the mock factory to re-run, reading the
    // now-set assistToolsOverride and returning fakeRegistryTools.
    jest.resetModules();

    const { AssistService: LocalAssistService } = await import('./assist.service.js');
    const repos = fakeRepoFactory();
    const events: Array<{ name: string; payload: unknown }> = [];
    const eventEmitter = {
      emit: (n: string, p: unknown) => {
        events.push({ name: n, payload: p });
        return true;
      },
    };
    const msg = repos.msg as unknown as {
      update: (where: { id: string }, partial: Record<string, unknown>) => Promise<unknown>;
    };
    msg.update = (where, partial) => {
      const row = repos.messages.find((m) => m.id === where.id);
      if (row) Object.assign(row, partial);
      return Promise.resolve({ affected: row ? 1 : 0 });
    };
    const localSvc = new LocalAssistService(
      repos.conv as unknown as Repository<AssistConversation>,
      repos.conv as unknown as Repository<AssistConversation>,
      repos.msg as unknown as Repository<AssistMessage>,
      repos.msg as unknown as Repository<AssistMessage>,
      eventEmitter as unknown as KFEventEmitterV2,
      new CostCalculatorService(makeCache()),
      new CanvasSummaryService(),
      fakeFlowTemplateContext(),
      new AssistStreamService(),
      fakeFlowsService(),
      fakeTemplatesService(),
      {} as unknown as SecretRefsServiceP,
      { listManifests: () => [] },
      {} as unknown as ComponentAIMetadataServiceP,
      {} as unknown as ConnectorInstanceServiceP,
      defaultOkUserResolver,
      {} as unknown as ConnectorRegistryServiceP,
      {
        reserve: jest.fn().mockResolvedValue({ reservationId: null, warningTriggered: false }),
        release: jest.fn().mockResolvedValue(undefined),
        assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
        // Every turn now reserves regardless of funding source (bryced ruling
        // 2026-08-06) — these generic helper mocks don't exercise the credit
        // gate itself, so a fail-open null-id response keeps them on the same
        // "proceeds normally, falls back to the read-only check" path they took
        // before the hoist.
        reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: null }),
        releaseCredits: jest.fn().mockResolvedValue(undefined),
      } as unknown as BudgetGate,
      fakeUserService(AUTHORIZED_ASSIST_PERMS), // SVC-SEC-154: fakes above now declare requiredPermissions; actor must hold them
      null as unknown as RunsEnqueueService,
      null as unknown as RunsQueryService,
      null as unknown as RunsRerunService,
      null as unknown as RunsCancelService,
      null as unknown as RunInspectorService,
      fakeAssistUndoService(),
      fakeAssistCompaction(),
      nullOrgConfigRead,
      fakeOrgTitleService(),
      fakeUsageRecorder(),
      fakeCreditHeartbeat().asService,
      freeTurnLock,
    );

    const anthropicMock2 = {
      messages: {
        stream: jest
          .fn()
          .mockReturnValueOnce(
            asyncIterable([
              {
                type: 'content_block_start',
                content_block: {
                  type: 'tool_use',
                  id: 'tu-bad-1',
                  name: AssistToolNameENUM.LIST_CATEGORIES,
                  input: {},
                },
              },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } },
            ]),
          )
          .mockReturnValueOnce(
            asyncIterable([
              { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 2 } },
            ]),
          ),
      },
    };
    spyBuildClient(localSvc, anthropicMock2);

    const sinkEvents: Array<{ type: string; [k: string]: unknown }> = [];
    const sink = {
      events: sinkEvents,
      emit: (e: { type: string; [k: string]: unknown }) => sinkEvents.push(e),
      close: jest.fn(),
    };

    await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'list' }, sink);

    const errorEvent = sinkEvents.find((e) => e.type === 'error' && (e as unknown as { code: string }).code === 'tool_output_invalid');
    expect(errorEvent).toBeDefined();
    expect(sinkEvents.find((e) => e.type === 'tool-result')).toMatchObject({ callId: 'tu-bad-1', isError: true });
    expect(sinkEvents.at(-1)?.type).toBe('done');
  });
});

// ─── AssistService — tool-result redaction (P0.1 Phase 2) ────────────────────
//
// A tool handler that returns secret-shaped data must have those values scrubbed
// before they reach the browser SSE channel (emitToolResult) or the DB
// (blocks.push tool-result). We inject a fake tool whose handler returns a
// value containing a raw API key, then assert both surfaces are clean.

describe('AssistService — tool-result redaction (P0.1 Phase 2)', () => {
  const SECRET_IN_RESULT = 'sk_' + 'live_resultSecret12345678901234';
  const fakeResultTools: RegistryTools = [
    {
      name: AssistToolNameENUM.LIST_CATEGORIES,
      description: 'test',
      inputSchema: z.object({}),
      outputSchema: null as unknown as z.ZodTypeAny, // skip output validation
      mcpReadOnly: false,
      surfaces: ['flow'] as const,
      requiredPermissions: PermissionENUM.FLOW_READ, // SVC-SEC-154: the dispatcher now fails closed on empty perms
      // handler intentionally returns a secret-shaped value in the result
      handler: () => Promise.resolve({ categories: [{ apiKey: SECRET_IN_RESULT }] }),
    },
  ];

  beforeAll(() => {
    assistToolsOverride = fakeResultTools;
  });

  afterAll(() => {
    assistToolsOverride = null;
    jest.resetModules();
  });

  it('scrubs secret-shaped values from tool-result BEFORE SSE emit and DB persist', async () => {
    jest.resetModules();
    const { AssistService: LocalAssistService } = await import('./assist.service.js');
    const repos = fakeRepoFactory();
    const events: Array<{ name: string; payload: unknown }> = [];
    const eventEmitter = {
      emit: (n: string, p: unknown) => {
        events.push({ name: n, payload: p });
        return true;
      },
    };
    const msg = repos.msg as unknown as {
      update: (where: { id: string }, partial: Record<string, unknown>) => Promise<unknown>;
    };
    msg.update = (where, partial) => {
      const row = repos.messages.find((m) => m.id === where.id);
      if (row) Object.assign(row, partial);
      return Promise.resolve({ affected: row ? 1 : 0 });
    };
    const localSvc = new LocalAssistService(
      repos.conv as unknown as Repository<AssistConversation>,
      repos.conv as unknown as Repository<AssistConversation>,
      repos.msg as unknown as Repository<AssistMessage>,
      repos.msg as unknown as Repository<AssistMessage>,
      eventEmitter as unknown as KFEventEmitterV2,
      new CostCalculatorService(makeCache()),
      new CanvasSummaryService(),
      fakeFlowTemplateContext(),
      new AssistStreamService(),
      fakeFlowsService(),
      fakeTemplatesService(),
      {} as unknown as SecretRefsServiceP,
      { listManifests: () => [] },
      {} as unknown as ComponentAIMetadataServiceP,
      {} as unknown as ConnectorInstanceServiceP,
      defaultOkUserResolver,
      {} as unknown as ConnectorRegistryServiceP,
      {
        reserve: jest.fn().mockResolvedValue({ reservationId: null, warningTriggered: false }),
        release: jest.fn().mockResolvedValue(undefined),
        assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
        // Every turn now reserves regardless of funding source (bryced ruling
        // 2026-08-06) — these generic helper mocks don't exercise the credit
        // gate itself, so a fail-open null-id response keeps them on the same
        // "proceeds normally, falls back to the read-only check" path they took
        // before the hoist.
        reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: null }),
        releaseCredits: jest.fn().mockResolvedValue(undefined),
      } as unknown as BudgetGate,
      fakeUserService(AUTHORIZED_ASSIST_PERMS), // SVC-SEC-154: fakes above now declare requiredPermissions; actor must hold them
      null as unknown as RunsEnqueueService,
      null as unknown as RunsQueryService,
      null as unknown as RunsRerunService,
      null as unknown as RunsCancelService,
      null as unknown as RunInspectorService,
      fakeAssistUndoService(),
      fakeAssistCompaction(),
      nullOrgConfigRead,
      fakeOrgTitleService(),
      fakeUsageRecorder(),
      fakeCreditHeartbeat().asService,
      freeTurnLock,
    );

    const anthropicMockResult = {
      messages: {
        stream: jest
          .fn()
          .mockReturnValueOnce(
            asyncIterable([
              {
                type: 'content_block_start',
                index: 0,
                content_block: {
                  type: 'tool_use',
                  id: 'tu-result-1',
                  name: AssistToolNameENUM.LIST_CATEGORIES,
                  input: {},
                },
              },
              { type: 'content_block_stop', index: 0 },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } },
            ]),
          )
          .mockReturnValueOnce(
            asyncIterable([
              { type: 'content_block_delta', delta: { type: 'text_delta', text: 'done' } },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 5, output_tokens: 2 } },
            ]),
          ),
      },
    };
    spyBuildClient(localSvc, anthropicMockResult);

    const sinkEvents: Array<{ type: string; [k: string]: unknown }> = [];
    const sink = {
      events: sinkEvents,
      emit: (e: { type: string; [k: string]: unknown }) => sinkEvents.push(e),
      close: jest.fn(),
    };

    await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'list' }, sink);

    // (1) SSE: no tool-result event should carry the raw secret
    expect(JSON.stringify(sinkEvents)).not.toContain(SECRET_IN_RESULT);

    // (2) DB: no persisted block should carry the raw secret
    const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    expect(JSON.stringify(assistantMsg?.blocks)).not.toContain(SECRET_IN_RESULT);

    expect(sinkEvents.at(-1)?.type).toBe('done');
  });
});

// ─── AssistService — get_credential_schema redaction exemption (Round-4 Task 1, forensics finding A) ──
//
// get_credential_schema's per-field `key` property (the field IDENTIFIER, e.g.
// 'authType') collides with SENSITIVE_KEY_SEGMENTS' literal 'key' entry, so the
// generic P0.1 redactor above was nuking it to [REDACTED] on every vendor —
// defeating the tool's entire purpose. REDACTION_EXEMPT_TOOL_RESULTS scopes an
// exemption by tool NAME so this one tool's result-direction data survives
// persistence unredacted. The control case proves the exemption did NOT
// over-broaden: a DIFFERENT, non-exempt tool returning a `key` property must
// still redact.

describe('AssistService — get_credential_schema redaction exemption (Round-4 Task 1)', () => {
  const fakeSchemaExemptionTools: RegistryTools = [
    {
      name: AssistToolNameENUM.GET_CREDENTIAL_SCHEMA,
      description: 'test',
      inputSchema: z.object({}),
      outputSchema: null as unknown as z.ZodTypeAny,
      mcpReadOnly: true,
      surfaces: ['flow'] as const,
      requiredPermissions: PermissionENUM.FLOW_READ, // SVC-SEC-154: the dispatcher now fails closed on empty perms
      handler: () => Promise.resolve({ vendor: 'generic_http', testable: true, fields: [{ key: 'authType', displayName: 'Auth Type' }] }),
    },
    {
      // Control: a DIFFERENT, non-exempt tool whose result also has a `key`
      // property — must still be redacted (guards against over-broadening).
      name: AssistToolNameENUM.CREATE_CONNECTOR_INSTANCE,
      description: 'test',
      inputSchema: z.object({}),
      outputSchema: null as unknown as z.ZodTypeAny,
      mcpReadOnly: false,
      surfaces: ['flow'] as const,
      requiredPermissions: PermissionENUM.CONNECTOR_MANAGE, // SVC-SEC-154: the dispatcher now fails closed on empty perms
      handler: () => Promise.resolve({ key: 'sk-ant-api03-MadeUpForThisTest00000' }),
    },
  ];

  beforeAll(() => {
    assistToolsOverride = fakeSchemaExemptionTools;
  });

  afterAll(() => {
    assistToolsOverride = null;
    jest.resetModules();
  });

  function buildLocalSvcForOverride() {
    const repos = fakeRepoFactory();
    const events: Array<{ name: string; payload: unknown }> = [];
    const eventEmitter = {
      emit: (n: string, p: unknown) => {
        events.push({ name: n, payload: p });
        return true;
      },
    };
    const msg = repos.msg as unknown as {
      update: (where: { id: string }, partial: Record<string, unknown>) => Promise<unknown>;
    };
    msg.update = (where, partial) => {
      const row = repos.messages.find((m) => m.id === where.id);
      if (row) Object.assign(row, partial);
      return Promise.resolve({ affected: row ? 1 : 0 });
    };
    return { repos, eventEmitter };
  }

  it('does NOT redact get_credential_schema results — fields[].key survives SSE emit and DB persist', async () => {
    jest.resetModules();
    const { AssistService: LocalAssistService } = await import('./assist.service.js');
    const { repos, eventEmitter } = buildLocalSvcForOverride();
    const localSvc = new LocalAssistService(
      repos.conv as unknown as Repository<AssistConversation>,
      repos.conv as unknown as Repository<AssistConversation>,
      repos.msg as unknown as Repository<AssistMessage>,
      repos.msg as unknown as Repository<AssistMessage>,
      eventEmitter as unknown as KFEventEmitterV2,
      new CostCalculatorService(makeCache()),
      new CanvasSummaryService(),
      fakeFlowTemplateContext(),
      new AssistStreamService(),
      fakeFlowsService(),
      fakeTemplatesService(),
      {} as unknown as SecretRefsServiceP,
      { listManifests: () => [] },
      {} as unknown as ComponentAIMetadataServiceP,
      {} as unknown as ConnectorInstanceServiceP,
      defaultOkUserResolver,
      {} as unknown as ConnectorRegistryServiceP,
      {
        reserve: jest.fn().mockResolvedValue({ reservationId: null, warningTriggered: false }),
        release: jest.fn().mockResolvedValue(undefined),
        assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
        // Every turn now reserves regardless of funding source (bryced ruling
        // 2026-08-06) — these generic helper mocks don't exercise the credit
        // gate itself, so a fail-open null-id response keeps them on the same
        // "proceeds normally, falls back to the read-only check" path they took
        // before the hoist.
        reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: null }),
        releaseCredits: jest.fn().mockResolvedValue(undefined),
      } as unknown as BudgetGate,
      fakeUserService(AUTHORIZED_ASSIST_PERMS), // SVC-SEC-154: fakes above now declare requiredPermissions; actor must hold them
      null as unknown as RunsEnqueueService,
      null as unknown as RunsQueryService,
      null as unknown as RunsRerunService,
      null as unknown as RunsCancelService,
      null as unknown as RunInspectorService,
      fakeAssistUndoService(),
      fakeAssistCompaction(),
      nullOrgConfigRead,
      fakeOrgTitleService(),
      fakeUsageRecorder(),
      fakeCreditHeartbeat().asService,
      freeTurnLock,
    );

    const anthropicMockSchema = {
      messages: {
        stream: jest
          .fn()
          .mockReturnValueOnce(
            asyncIterable([
              {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'tool_use', id: 'tu-schema-1', name: AssistToolNameENUM.GET_CREDENTIAL_SCHEMA, input: { vendor: 'generic_http' } },
              },
              { type: 'content_block_stop', index: 0 },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } },
            ]),
          )
          .mockReturnValueOnce(
            asyncIterable([
              { type: 'content_block_delta', delta: { type: 'text_delta', text: 'done' } },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 5, output_tokens: 2 } },
            ]),
          ),
      },
    };
    spyBuildClient(localSvc, anthropicMockSchema);

    const sinkEvents: Array<{ type: string; [k: string]: unknown }> = [];
    const sink = {
      events: sinkEvents,
      emit: (e: { type: string; [k: string]: unknown }) => sinkEvents.push(e),
      close: jest.fn(),
    };

    await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'what fields does generic_http need' }, sink);

    // (1) SSE: the tool-result event must retain the real field key.
    const toolResultEvent = sinkEvents.find((e) => e.type === 'tool-result') as { result?: { fields?: Array<{ key: string }> } } | undefined;
    expect(toolResultEvent?.result?.fields?.[0]?.key).toBe('authType');
    expect(JSON.stringify(sinkEvents)).not.toContain('[REDACTED]');

    // (2) DB: the persisted tool-result block must retain the real field key.
    const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    const toolResultBlock = (assistantMsg?.blocks as Array<{ kind: string; result?: { fields?: Array<{ key: string }> } }>).find((b) => b.kind === 'tool-result');
    expect(toolResultBlock?.result?.fields?.[0]?.key).toBe('authType');
    expect(JSON.stringify(assistantMsg?.blocks)).not.toContain('[REDACTED]');
  });

  it('CONTROL: a non-exempt tool result with a `key` property still redacts (no over-broadening)', async () => {
    jest.resetModules();
    const { AssistService: LocalAssistService } = await import('./assist.service.js');
    const { repos, eventEmitter } = buildLocalSvcForOverride();
    const localSvc = new LocalAssistService(
      repos.conv as unknown as Repository<AssistConversation>,
      repos.conv as unknown as Repository<AssistConversation>,
      repos.msg as unknown as Repository<AssistMessage>,
      repos.msg as unknown as Repository<AssistMessage>,
      eventEmitter as unknown as KFEventEmitterV2,
      new CostCalculatorService(makeCache()),
      new CanvasSummaryService(),
      fakeFlowTemplateContext(),
      new AssistStreamService(),
      fakeFlowsService(),
      fakeTemplatesService(),
      {} as unknown as SecretRefsServiceP,
      { listManifests: () => [] },
      {} as unknown as ComponentAIMetadataServiceP,
      {} as unknown as ConnectorInstanceServiceP,
      defaultOkUserResolver,
      {} as unknown as ConnectorRegistryServiceP,
      {
        reserve: jest.fn().mockResolvedValue({ reservationId: null, warningTriggered: false }),
        release: jest.fn().mockResolvedValue(undefined),
        assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
        // Every turn now reserves regardless of funding source (bryced ruling
        // 2026-08-06) — these generic helper mocks don't exercise the credit
        // gate itself, so a fail-open null-id response keeps them on the same
        // "proceeds normally, falls back to the read-only check" path they took
        // before the hoist.
        reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: null }),
        releaseCredits: jest.fn().mockResolvedValue(undefined),
      } as unknown as BudgetGate,
      fakeUserService(AUTHORIZED_ASSIST_PERMS), // SVC-SEC-154: fakes above now declare requiredPermissions; actor must hold them
      null as unknown as RunsEnqueueService,
      null as unknown as RunsQueryService,
      null as unknown as RunsRerunService,
      null as unknown as RunsCancelService,
      null as unknown as RunInspectorService,
      fakeAssistUndoService(),
      fakeAssistCompaction(),
      nullOrgConfigRead,
      fakeOrgTitleService(),
      fakeUsageRecorder(),
      fakeCreditHeartbeat().asService,
      freeTurnLock,
    );

    const anthropicMockControl = {
      messages: {
        stream: jest
          .fn()
          .mockReturnValueOnce(
            asyncIterable([
              {
                type: 'content_block_start',
                index: 0,
                content_block: {
                  type: 'tool_use',
                  id: 'tu-control-1',
                  name: AssistToolNameENUM.CREATE_CONNECTOR_INSTANCE,
                  input: { connectorId: '11111111-1111-1111-1111-111111111111', name: 'My Service' },
                },
              },
              { type: 'content_block_stop', index: 0 },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } },
            ]),
          )
          .mockReturnValueOnce(
            asyncIterable([
              { type: 'content_block_delta', delta: { type: 'text_delta', text: 'done' } },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 5, output_tokens: 2 } },
            ]),
          ),
      },
    };
    spyBuildClient(localSvc, anthropicMockControl);

    const sinkEvents: Array<{ type: string; [k: string]: unknown }> = [];
    const sink = {
      events: sinkEvents,
      emit: (e: { type: string; [k: string]: unknown }) => sinkEvents.push(e),
      close: jest.fn(),
    };

    await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'connect service' }, sink);

    // (1) SSE: the non-exempt tool's `key` property must still be redacted.
    const toolResultEvent = sinkEvents.find((e) => e.type === 'tool-result') as { result?: { key?: string } } | undefined;
    expect(toolResultEvent?.result?.key).toBe('[REDACTED]');

    // (2) DB: same for the persisted block.
    const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    const toolResultBlock = (assistantMsg?.blocks as Array<{ kind: string; result?: { key?: string } }>).find((b) => b.kind === 'tool-result');
    expect(toolResultBlock?.result?.key).toBe('[REDACTED]');
  });
});

// ─── AssistService — config resolver gates ────────────────────────────────────

describe('AssistService — config resolver gates', () => {
  let service: AssistServiceType;
  let repos: ReturnType<typeof fakeRepoFactory>;
  const events2: Array<{ name: string; payload: unknown }> = [];
  const eventEmitter2 = {
    emit: (name: string, payload: unknown) => {
      events2.push({ name, payload });
      return true;
    },
  };

  const orgId = 'org-1';
  const flowId = 'flow-1';
  const userId = 'user-1';

  beforeEach(() => {
    repos = fakeRepoFactory();
    events2.length = 0;
    const msg = repos.msg as unknown as {
      update: (where: { id: string }, partial: Record<string, unknown>) => Promise<unknown>;
    };
    msg.update = (where, partial) => {
      const row = repos.messages.find((m) => m.id === where.id);
      if (row) Object.assign(row, partial);
      return Promise.resolve({ affected: row ? 1 : 0 });
    };
    service = new AssistService(
      repos.conv as unknown as Repository<AssistConversation>,
      repos.conv as unknown as Repository<AssistConversation>,
      repos.msg as unknown as Repository<AssistMessage>,
      repos.msg as unknown as Repository<AssistMessage>,
      eventEmitter2 as unknown as KFEventEmitterV2,
      new CostCalculatorService(makeCache()),
      new CanvasSummaryService(),
      fakeFlowTemplateContext(),
      new AssistStreamService(),
      fakeFlowsService(),
      fakeTemplatesService(),
      {} as unknown as SecretRefsServiceP,
      { listManifests: () => [] },
      {} as unknown as ComponentAIMetadataServiceP,
      {} as unknown as ConnectorInstanceServiceP,
      defaultOkUserResolver,
      {} as unknown as ConnectorRegistryServiceP,
      {
        reserve: jest.fn().mockResolvedValue({ reservationId: null, warningTriggered: false }),
        release: jest.fn().mockResolvedValue(undefined),
        assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
        // Every turn now reserves regardless of funding source (bryced ruling
        // 2026-08-06) — these generic helper mocks don't exercise the credit
        // gate itself, so a fail-open null-id response keeps them on the same
        // "proceeds normally, falls back to the read-only check" path they took
        // before the hoist.
        reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: null }),
        releaseCredits: jest.fn().mockResolvedValue(undefined),
      } as unknown as BudgetGate,
      fakeUserService(),
      null as unknown as RunsEnqueueService,
      null as unknown as RunsQueryService,
      null as unknown as RunsRerunService,
      null as unknown as RunsCancelService,
      null as unknown as RunInspectorService,
      fakeAssistUndoService(),
      fakeAssistCompaction(),
      nullOrgConfigRead,
      fakeOrgTitleService(),
      fakeUsageRecorder(),
      fakeCreditHeartbeat().asService,
      freeTurnLock,
    );
  });

  it('greet throws 403 when assistMode is DISABLED', async () => {
    service.setAssistUserConfigForTest(fakeUserResolver({ status: 'DISABLED' }));
    await expect(service.greet(orgId, flowId, userId)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('sendUserMessage throws 503 when platform key not set', async () => {
    service.setAssistUserConfigForTest(fakeUserResolver({ status: 'NOT_CONFIGURED', reason: 'platform_key_not_set' }));
    const sink: SseSink = { emit: jest.fn(), close: jest.fn() };
    await expect(service.sendUserMessage(orgId, flowId, userId, { text: 'hi' }, sink)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('uses the resolved modelId on the Anthropic stream call', async () => {
    service.setAssistUserConfigForTest(fakeUserResolver({ status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-sonnet-5-6', apiKey: 'sk-ant-test', baseUrl: null, source: 'org' }));
    const streamSpy = jest.fn(() => asyncIterable([{ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 0, output_tokens: 0 } }]));
    const mockAnthropicInstance = { messages: { stream: streamSpy } };
    spyBuildClient(service, mockAnthropicInstance);
    const sink: SseSink = { emit: jest.fn(), close: jest.fn() };
    await service.sendUserMessage(orgId, flowId, userId, { text: 'hi' }, sink);
    expect(streamSpy).toHaveBeenCalledWith(expect.objectContaining({ model: 'claude-sonnet-5-6' }), expect.objectContaining({ timeout: 90_000 }));
  });

  it('does not log apiKey length — only logs apiKeyPresent boolean (L6 security fix)', async () => {
    // SECURITY (audit L6): verify the log line never emits key-length metadata.
    service.setAssistUserConfigForTest(fakeUserResolver({ status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', apiKey: 'sk-ant-test-key', baseUrl: null, source: 'org' }));
    const streamSpy = jest.fn(() => asyncIterable([{ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 0, output_tokens: 0 } }]));
    spyBuildClient(service, { messages: { stream: streamSpy } });
    const logSpy = jest.spyOn((service as unknown as { logger: { log: jest.Mock } }).logger, 'log');
    const sink: SseSink = { emit: jest.fn(), close: jest.fn() };
    await service.sendUserMessage(orgId, flowId, userId, { text: 'hi' }, sink);
    const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).not.toMatch(/apiKeyLen/);
    expect(logged).not.toMatch(/apiKey.*length/i);
    expect(logged).toMatch(/apiKeyPresent=true/);
    logSpy.mockRestore();
  });
});

// ─── Budget gate tests ────────────────────────────────────────────────────────

describe('AssistService — sendUserMessage budget gate', () => {
  let repos: ReturnType<typeof fakeRepoFactory>;
  const events: Array<{ name: string; payload: unknown }> = [];
  const eventEmitter = {
    emit: (name: string, payload: unknown) => {
      events.push({ name, payload });
      return true;
    },
  };

  const anthropicMock: {
    messages: { stream: jest.Mock<unknown, [{ messages: unknown[]; model?: string }]> };
  } = {
    messages: { stream: jest.fn() as jest.Mock<unknown, [{ messages: unknown[]; model?: string }]> },
  };

  function fakeSink() {
    const sinkEvents: Array<{ type: string; [k: string]: unknown }> = [];
    return {
      events: sinkEvents,
      emit: (e: { type: string; [k: string]: unknown }) => sinkEvents.push(e),
      close: jest.fn(),
    };
  }

  // Minimal trivial anthropic stream that ends immediately
  function trivialStream() {
    return asyncIterable([
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 5, output_tokens: 2 } },
    ]);
  }

  /**
   * The hold lifecycle now belongs to PLATFORM-funded turns ONLY — a BYO turn
   * (source 'org' or 'user') pays its own provider and takes no holds at all —
   * so this block's default resolver is a platform-funded one. That keeps every
   * pre-existing assertion in this describe (block UX, warning, fail-open,
   * once-per-turn, release-on-every-terminal-path) pinning the same behaviour it
   * always did, on the arm that behaviour now lives on. The BYO arms are
   * asserted explicitly by the (T4-*) tests below.
   */
  interface BudgetGateMock {
    // `reserve`/`release` are the retired CENTS pair (FLUX-UX-1 C3). Kept as
    // optional slots so a spec may still stub them to prove they are NEVER
    // called; BudgetGate itself no longer declares them.
    reserve?: jest.Mock;
    release?: jest.Mock;
    reserveCreditsForPlatformCost?: jest.Mock;
    releaseCredits?: jest.Mock;
    assertCreditsAvailable?: jest.Mock;
  }

  function platformResolver(modelId = 'claude-opus-5-6'): AssistUserConfigService {
    return fakeUserResolver({ status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId, apiKey: 'sk-plat-test', baseUrl: null, source: 'platform' });
  }

  function buildSvc(budgetGateMock: BudgetGateMock, opts?: { resolver?: AssistUserConfigService; recorder?: AssistUsageRecorder; heartbeat?: CreditHoldHeartbeat }) {
    repos = fakeRepoFactory();
    events.length = 0;
    anthropicMock.messages.stream = jest.fn() as jest.Mock<unknown, [{ messages: unknown[]; model?: string }]>;
    budgetGateMock.release ??= jest.fn().mockResolvedValue(undefined);
    budgetGateMock.reserveCreditsForPlatformCost ??= jest.fn().mockResolvedValue({ reservationId: 'cr-1' });
    budgetGateMock.releaseCredits ??= jest.fn().mockResolvedValue(undefined);
    budgetGateMock.assertCreditsAvailable ??= jest.fn().mockResolvedValue(undefined);

    const msg = repos.msg as unknown as {
      update: (where: { id: string }, partial: Record<string, unknown>) => Promise<unknown>;
    };
    msg.update = (where, partial) => {
      const row = repos.messages.find((m) => m.id === where.id);
      if (row) Object.assign(row, partial);
      return Promise.resolve({ affected: row ? 1 : 0 });
    };

    const svc = new AssistService(
      repos.conv as unknown as Repository<AssistConversation>,
      repos.conv as unknown as Repository<AssistConversation>,
      repos.msg as unknown as Repository<AssistMessage>,
      repos.msg as unknown as Repository<AssistMessage>,
      eventEmitter as unknown as KFEventEmitterV2,
      new CostCalculatorService(makeCache()),
      new CanvasSummaryService(),
      fakeFlowTemplateContext(),
      new AssistStreamService(),
      fakeFlowsService(),
      fakeTemplatesService(),
      {} as unknown as SecretRefsServiceP,
      { listManifests: () => [] },
      {} as unknown as ComponentAIMetadataServiceP,
      {} as unknown as ConnectorInstanceServiceP,
      opts?.resolver ?? platformResolver(),
      {} as unknown as ConnectorRegistryServiceP,
      budgetGateMock as unknown as BudgetGate,
      fakeUserService(AUTHORIZED_ASSIST_PERMS), // authorized assist user (see AUTHORIZED_ASSIST_PERMS) — request_user_input requires FLOW_EDIT
      null as unknown as RunsEnqueueService,
      null as unknown as RunsQueryService,
      null as unknown as RunsRerunService,
      null as unknown as RunsCancelService,
      null as unknown as RunInspectorService,
      fakeAssistUndoService(),
      fakeAssistCompaction(),
      nullOrgConfigRead,
      fakeOrgTitleService(),
      opts?.recorder ?? fakeUsageRecorder(),
      opts?.heartbeat ?? fakeCreditHeartbeat().asService,
      freeTurnLock,
    );
    spyBuildClient(svc, anthropicMock);
    return svc;
  }

  // ASMISC-2: dispatch now RESERVES once per turn (reserve throws
  // BudgetExceededException when blocked) instead of re-checking verdict per
  // loop iteration. The graceful in-stream BUDGET_EXCEEDED UX is preserved by
  // catching the exception and emitting the SSE error + finalizing.
  it('(a) reserve blocked → emits SSE error with BUDGET_EXCEEDED and never opens anthropic stream', async () => {
    const budgetGate = {
      reserveCreditsForPlatformCost: jest.fn().mockRejectedValue(
        new BudgetExceededException({
          code: 'BUDGET_EXCEEDED',
          blockedBy: TokenBudgetBlockerENUM.CREDITS,
          remaining: { day: null, week: null, month: null, year: '0' },
          cap: { day: null, week: null, month: null, year: '0' },
          currency: 'CREDITS',
          message: 'Credit balance exhausted',
        }),
      ),
    };
    const svc = buildSvc(budgetGate);
    const sink = fakeSink();
    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, sink);
    const errorEvent = sink.events.find((e) => e.type === 'error' && (e as { code?: string }).code === 'BUDGET_EXCEEDED');
    expect(errorEvent).toBeDefined();
    expect(anthropicMock.messages.stream).not.toHaveBeenCalled();
    expect(sink.events.at(-1)?.type).toBe('done');
    // The placeholder assistant message is finalized with a BUDGET_EXCEEDED error
    // block — not left empty/orphaned. (F7-budget-orphan)
    const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    // F2 review: the pause copy now prefers the exception's own `message`
    // field (built by BudgetGate) over the raw blockedBy enum template.
    expect(assistantMsg?.blocks).toEqual([{ kind: 'error', code: 'BUDGET_EXCEEDED', message: 'Credit balance exhausted — assistant paused.' }]);
  });

  // F2 review: blockedBy=BILLING previously rendered "BILLING cap reached —
  // assistant paused." (the raw enum value). It must now render the richer
  // human message BudgetGate.assertCreditsAvailable already built.
  it('(a2) reserve blocked by BILLING → pause copy uses the exception message, not the raw blockedBy enum', async () => {
    const budgetGate = {
      reserveCreditsForPlatformCost: jest.fn().mockRejectedValue(
        new BudgetExceededException({
          code: 'BUDGET_EXCEEDED',
          blockedBy: TokenBudgetBlockerENUM.BILLING,
          remaining: { day: null, week: null, month: null, year: '0' },
          cap: { day: null, week: null, month: null, year: '0' },
          currency: 'CREDITS',
          message: 'Subscription inactive — billing period ended',
        }),
      ),
    };
    const svc = buildSvc(budgetGate);
    const sink = fakeSink();
    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, sink);
    const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    // toEqual (not toContain) proves the copy is the human message, not the
    // old raw-enum template ("BILLING cap reached — assistant paused.").
    expect(assistantMsg?.blocks).toEqual([{ kind: 'error', code: 'BUDGET_EXCEEDED', message: 'Subscription inactive — billing period ended — assistant paused.' }]);
  });

  /**
   * SVC-SEC-054 ruling #18. A degraded token-svc now denies an Assist turn (the
   * ruling's accepted cost), but the user must be told the TRUTH about why.
   * Rendering this as BUDGET_EXCEEDED would tell a user with a healthy balance
   * that their credits ran out — a false support ticket manufactured out of our
   * own downtime.
   */
  it('(a3) credit check UNAVAILABLE → distinct code + honest copy, never BUDGET_EXCEEDED', async () => {
    const budgetGate = { reserveCreditsForPlatformCost: jest.fn().mockRejectedValue(new BudgetGateUnavailableException('credit_peg')) };
    const svc = buildSvc(budgetGate);
    const sink = fakeSink();

    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, sink);

    // Same graceful in-stream UX as an over-cap block: error event, done, and a
    // finalized (not orphaned) assistant message.
    expect(sink.events.find((e) => e.type === 'error' && (e as { code?: string }).code === 'BUDGET_CHECK_UNAVAILABLE')).toBeDefined();
    expect(sink.events.find((e) => e.type === 'error' && (e as { code?: string }).code === 'BUDGET_EXCEEDED')).toBeUndefined();
    expect(anthropicMock.messages.stream).not.toHaveBeenCalled();
    expect(sink.events.at(-1)?.type).toBe('done');

    const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    expect(assistantMsg?.blocks).toEqual([{ kind: 'error', code: 'BUDGET_CHECK_UNAVAILABLE', message: 'Billing service is temporarily unavailable — assistant paused. Please try again in a moment.' }]);
    // The copy must not make any claim about the org's balance.
    const msg = (assistantMsg?.blocks as Array<{ message: string }>)[0].message;
    expect(msg).not.toMatch(/exhaust|out of credit|cap reached/i);
  });

  it('(a4) a degraded BYO turn is denied too — the gate must not vanish on the arm an abuser would pick', async () => {
    // bryced ruling 2026-08-06: BYO now gates through the SAME reserve call a
    // platform turn does, so a degraded token-svc surfaces here, not on
    // assertCreditsAvailable (which the reserve subsumes and no longer falls
    // back to under a transport failure — only a healthy-but-hold-less answer
    // falls back to it).
    const budgetGate = { reserveCreditsForPlatformCost: jest.fn().mockRejectedValue(new BudgetGateUnavailableException('credit_reserve')) };
    const svc = buildSvc(budgetGate, {
      resolver: fakeUserResolver({ status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', apiKey: 'sk-byo-test', baseUrl: null, source: 'org' }),
    });
    const sink = fakeSink();

    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, sink);

    expect(sink.events.find((e) => e.type === 'error' && (e as { code?: string }).code === 'BUDGET_CHECK_UNAVAILABLE')).toBeDefined();
    expect(anthropicMock.messages.stream).not.toHaveBeenCalled();
  });

  it('(c) fail-open reservation (null id) → no BUDGET_EXCEEDED error, proceeds normally', async () => {
    const budgetGate = { reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: null }) };
    const svc = buildSvc(budgetGate);
    anthropicMock.messages.stream.mockReturnValueOnce(trivialStream());
    const sink = fakeSink();
    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, sink);
    const errorEvents = sink.events.filter((e) => e.type === 'error' && (e as { code?: string }).code === 'BUDGET_EXCEEDED');
    expect(errorEvents).toHaveLength(0);
    expect(anthropicMock.messages.stream).toHaveBeenCalledTimes(1);
    expect(sink.events.at(-1)?.type).toBe('done');
  });

  it('(d) reserve once per turn (not per dispatch iteration) — ASMISC-2/ASMISC-9', async () => {
    const budgetGate = { reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: 'r-1' }) };
    const svc = buildSvc(budgetGate);
    // Two-iteration turn: first stream emits a tool_use, second a final text.
    anthropicMock.messages.stream
      .mockReturnValueOnce(
        asyncIterable([
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't-1', name: 'set_field_value', input: {} } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 5, output_tokens: 2 } },
        ]),
      )
      .mockReturnValueOnce(trivialStream());
    const sink = fakeSink();
    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'set a field' }, sink);
    // Stream ran twice (tool dispatch loop) but reserve was called exactly once.
    expect(anthropicMock.messages.stream.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(budgetGate.reserveCreditsForPlatformCost).toHaveBeenCalledTimes(1);
  });

  it('(e) stream error releases the reservation before rethrow — ASMISC-2', async () => {
    const releaseCredits = jest.fn().mockResolvedValue(undefined);
    const budgetGate = { reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: 'r-99' }), releaseCredits };
    const svc = buildSvc(budgetGate);
    // Reject mid-iteration (NOT abort) — like the SDK on a transient error. The
    // dispatch loop's try/catch must release the reservation, then rethrow.
    anthropicMock.messages.stream.mockReturnValueOnce({
      [Symbol.asyncIterator](): AsyncIterator<unknown> {
        return {
          next: () => Promise.reject(new Error('anthropic exploded')),
        };
      },
    });
    const sink = fakeSink();
    await expect(svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, sink)).rejects.toThrow('anthropic exploded');
    expect(releaseCredits).toHaveBeenCalledWith('org-1', 'r-99');
  });

  // SVC-BUG-165: a mid-turn provider error AFTER an earlier iteration completed must not forfeit
  // the usage that iteration accrued nor orphan the placeholder assistant row empty.
  it('(e2) SVC-BUG-165: mid-turn error after a completed iteration finalizes — records usage + an error block, still rethrows', async () => {
    const budgetGate = { reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: 'r-1' }), releaseCredits: jest.fn().mockResolvedValue(undefined) };
    const svc = buildSvc(budgetGate);
    // Iteration 1 COMPLETES with a tool_use + usage; iteration 2 (after the tool result) rejects.
    anthropicMock.messages.stream
      .mockReturnValueOnce(
        asyncIterable([
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't-1', name: 'set_field_value', input: {} } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_start', message: { usage: { input_tokens: 7, output_tokens: 3 } } },
          { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
          { type: 'message_stop' },
        ]),
      )
      .mockReturnValueOnce({
        [Symbol.asyncIterator](): AsyncIterator<unknown> {
          return { next: () => Promise.reject(new Error('anthropic 529')) };
        },
      });
    const sink = fakeSink();
    await expect(svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'set a field' }, sink)).rejects.toThrow('anthropic 529');
    const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    expect(assistantMsg).toBeDefined();
    // Usage from the completed first iteration is recorded (proves finalize ran → org cap charged).
    expect(assistantMsg?.inputTokens).toBe(7);
    // The row carries an error block instead of being orphaned empty.
    const blocks = (assistantMsg?.blocks ?? []) as Array<{ kind: string; code?: string }>;
    expect(blocks.some((b) => b.kind === 'error' && b.code === 'provider_stream_error')).toBe(true);
    // MESSAGE_COMPLETED fired (the spend-recording event), and says for whom (svc-981-05).
    expect(events.filter((e) => e.name === ASSIST_EVENTS.MESSAGE_COMPLETED)).toEqual([expect.objectContaining({ payload: expect.objectContaining({ actorUserId: 'user-1' }) as object })]);
  });

  // ASMISC-2-GAP2: on a SUCCESSFUL turn the actual spend is recorded via the
  // usage pipeline (finalizeAssistantMessage → MESSAGE_COMPLETED). The pre-turn
  // reservation must be released so reserved_cents + total_cost_cents don't
  // double-count the spend during the reservation's TTL window. Release was
  // previously only wired on the abort/stream-error paths, so a successful turn
  // left the hold alive until TTL.
  it('(f) successful turn releases the reservation after usage is recorded — ASMISC-2-GAP2', async () => {
    const releaseCredits = jest.fn().mockResolvedValue(undefined);
    const budgetGate = { reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: 'r-ok' }), releaseCredits };
    const svc = buildSvc(budgetGate);
    anthropicMock.messages.stream.mockReturnValueOnce(trivialStream());
    const sink = fakeSink();
    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, sink);
    // Turn completed (done emitted) AND the reservation was freed.
    expect(sink.events.at(-1)?.type).toBe('done');
    expect(releaseCredits).toHaveBeenCalledWith('org-1', 'r-ok');
    expect(releaseCredits).toHaveBeenCalledTimes(1);
  });

  it('(g) form-prompt suspend releases the reservation after usage is recorded — ASMISC-2-GAP2', async () => {
    const releaseCredits = jest.fn().mockResolvedValue(undefined);
    const budgetGate = { reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: 'r-form' }), releaseCredits };
    const svc = buildSvc(budgetGate);
    anthropicMock.messages.stream.mockReturnValueOnce(
      asyncIterable([
        {
          type: 'content_block_start',
          content_block: {
            type: 'tool_use',
            id: 'tu-form',
            name: AssistToolNameENUM.REQUEST_USER_INPUT,
            input: { fields: [{ name: 'apiKey', label: 'API Key', kind: 'secret', required: true }] },
          },
        },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } },
      ]),
    );
    const sink = fakeSink();
    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'connect to slack' }, sink);
    // The turn suspended on a form-prompt (usage finalized) — the hold must be freed.
    expect(sink.events.find((e) => e.type === 'form-prompt')).toBeTruthy();
    expect(releaseCredits).toHaveBeenCalledWith('org-1', 'r-form');
  });

  it('(h) a release that rejects does not surface into the response path — ASMISC-2-GAP2', async () => {
    const releaseCredits = jest.fn().mockRejectedValue(new Error('token-svc down'));
    const budgetGate = { reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: 'r-throw' }), releaseCredits };
    const svc = buildSvc(budgetGate);
    anthropicMock.messages.stream.mockReturnValueOnce(trivialStream());
    const sink = fakeSink();
    // The turn must complete cleanly even though release() rejected (BudgetGate
    // swallows its own errors, but the call site must also not await-throw).
    await expect(svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, sink)).resolves.toBeUndefined();
    expect(sink.events.at(-1)?.type).toBe('done');
    expect(releaseCredits).toHaveBeenCalledWith('org-1', 'r-throw');
  });

  // T4 — bryced ruling 2026-08-06: a BYO turn now takes the SAME credit hold a
  // platform turn does, restoring parity with the org's self-imposed cents cap
  // (supersedes the 2026-08-02 posture — see the T4-prior git history for
  // that). `source` says which key paid the provider, and the two BYO values
  // ('user' and 'org') are identical in that respect: the org's own key is
  // charged directly and token-svc still waives credits for the eventual
  // charge, but the PRE-FLIGHT hold against the org's allotment now applies
  // regardless, closing the same check-then-act race platform turns already
  // closed. `reserveCreditsForPlatformCost` subsumes the read-only check, so
  // `assertCreditsAvailable` is NOT called when a real hold comes back.
  it.each([
    ['user', 'sk-usr-test'],
    ['org', 'sk-org-test'],
  ] as const)('(T4) source:%s (BYO) now takes a credit hold and settles it — parity with the platform arm', async (source, apiKey) => {
    const reserveCreditsForPlatformCost = jest.fn().mockResolvedValue({ reservationId: 'cr-byo-1' });
    const releaseCredits = jest.fn().mockResolvedValue(undefined);
    const assertCreditsAvailable = jest.fn().mockResolvedValue(undefined);
    const budgetGate = { reserveCreditsForPlatformCost, releaseCredits, assertCreditsAvailable };
    const svc = buildSvc(budgetGate, { resolver: fakeUserResolver({ status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', apiKey, baseUrl: null, source }) });
    anthropicMock.messages.stream.mockReturnValueOnce(trivialStream());
    const sink = fakeSink();

    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'byo funded hi' }, sink);

    expect(sink.events.at(-1)?.type).toBe('done');
    expect(reserveCreditsForPlatformCost).toHaveBeenCalledWith('org-1', expect.stringMatching(/^\d+$/), 'deny');
    // The reserve subsumes the read-only check — no double round-trip.
    expect(assertCreditsAvailable).not.toHaveBeenCalled();
    // The hold settles on the usage POST (site-A coverage below) and is
    // released here unconditionally, same as the platform arm.
    expect(releaseCredits).toHaveBeenCalledWith('org-1', 'cr-byo-1');
  });

  // A BYO org still falls back to the read-only check on a hold-less-but-healthy
  // answer (unpriceable model, missing peg) — the credits GATE must not vanish
  // along with the hold, same as the platform arm.
  it('(T4-fallback) BYO falls back to the read-only credit gate when no hold could be taken', async () => {
    const reserveCreditsForPlatformCost = jest.fn().mockResolvedValue({ reservationId: null });
    const assertCreditsAvailable = jest.fn().mockResolvedValue(undefined);
    const budgetGate = { reserveCreditsForPlatformCost, assertCreditsAvailable, releaseCredits: jest.fn().mockResolvedValue(undefined) };
    const svc = buildSvc(budgetGate, { resolver: fakeUserResolver({ status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', apiKey: 'sk-org-test', baseUrl: null, source: 'org' }) });
    anthropicMock.messages.stream.mockReturnValueOnce(trivialStream());

    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'byo funded hi' }, fakeSink());

    expect(assertCreditsAvailable).toHaveBeenCalledWith('org-1', 'deny');
  });

  // The point of gating credits on a BYO turn: a credit-less org is actually
  // REFUSED. Asserting only that the reserve was called would pass even if its
  // refusal were swallowed, so this pins the user-visible outcome — the same
  // in-stream BUDGET_EXCEEDED block a platform turn gets, and no provider call.
  it.each([
    ['user', 'sk-usr-test'],
    ['org', 'sk-org-test'],
  ] as const)('(T4-credits) source:%s (BYO) blocked when the cents cap is exhausted — reserve rejects, no provider call', async (source, apiKey) => {
    const reserveCreditsForPlatformCost = jest.fn().mockRejectedValue(
      new BudgetExceededException({
        code: 'BUDGET_EXCEEDED',
        blockedBy: TokenBudgetBlockerENUM.CREDITS,
        remaining: { day: null, week: null, month: null, year: '0' },
        cap: { day: null, week: null, month: null, year: '0' },
        currency: 'CREDITS',
        message: 'Out of credits',
      }),
    );
    const budgetGate = { reserveCreditsForPlatformCost };
    const svc = buildSvc(budgetGate, { resolver: fakeUserResolver({ status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', apiKey, baseUrl: null, source }) });
    const sink = fakeSink();

    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'byo no credits' }, sink);

    expect(sink.events.find((e) => e.type === 'error' && (e as { code?: string }).code === 'BUDGET_EXCEEDED')).toBeDefined();
    expect(anthropicMock.messages.stream).not.toHaveBeenCalled();
    expect(reserveCreditsForPlatformCost).toHaveBeenCalledTimes(1);
    const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    expect(assistantMsg?.blocks).toEqual([{ kind: 'error', code: 'BUDGET_EXCEEDED', message: 'Out of credits — assistant paused.' }]);
  });

  // Negative control for (T4-credits): if the hoist were reverted (BYO back to
  // a read-only `assertCreditsAvailable` check instead of the reserve), this
  // test's `reserveCreditsForPlatformCost` spy would NEVER be called for the
  // BYO arm — proving the block test above is not vacuously passing via some
  // other gate. Both arms run from the same construction so the control also
  // still proves the platform arm is untouched by this change.
  it('(T4-neg) BOTH platform and BYO now call reserveCreditsForPlatformCost — the BYO block test above is not vacuous', async () => {
    const platformHold = jest.fn().mockResolvedValue({ reservationId: 'cr-plat' });
    const platformSvc = buildSvc({ reserveCreditsForPlatformCost: platformHold });
    anthropicMock.messages.stream.mockReturnValueOnce(trivialStream());
    await platformSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'platform funded hi' }, fakeSink());

    // buildSvc re-seeds repos + the anthropic mock, so the second arm starts clean.
    const byoHold = jest.fn().mockResolvedValue({ reservationId: 'cr-byo' });
    const byoSvc = buildSvc({ reserveCreditsForPlatformCost: byoHold }, { resolver: fakeUserResolver({ status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', apiKey: 'sk-org-test', baseUrl: null, source: 'org' }) });
    anthropicMock.messages.stream.mockReturnValueOnce(trivialStream());
    await byoSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'byo funded hi' }, fakeSink());

    expect(platformHold).toHaveBeenCalledTimes(1);
    expect(byoHold).toHaveBeenCalledTimes(1);
    // The hold is sized from the turn's own cost estimate, not a constant — a
    // missing or non-numeric amount would mean it is not pricing the turn.
    expect((platformHold.mock.calls as unknown as unknown[][])[0][1]).toEqual(expect.stringMatching(/^\d+$/));
  });
});

// ─── Turn metering + platform credit lifecycle ────────────────────────────────
//
// The turn's spend is posted to token-svc once, however the turn ends. The
// assistant message's id is the idempotency key. A platform-funded turn additionally settles
// its credit hold by naming it on that same POST, which token-svc consumes
// inside the recording transaction.

describe('AssistService — turn usage metering (site A)', () => {
  let repos: ReturnType<typeof fakeRepoFactory>;
  const eventEmitter = { emit: jest.fn().mockReturnValue(true) };

  const anthropicMock: { messages: { stream: jest.Mock<unknown, [{ messages: unknown[]; model?: string }]> } } = {
    messages: { stream: jest.fn() as jest.Mock<unknown, [{ messages: unknown[]; model?: string }]> },
  };

  function fakeSink() {
    const sinkEvents: Array<{ type: string; [k: string]: unknown }> = [];
    return { events: sinkEvents, emit: (e: { type: string; [k: string]: unknown }) => sinkEvents.push(e), close: jest.fn() };
  }

  /** One iteration, 5 in / 2 out / 3 cache-write / 7 cache-read, then settle. */
  function usageStream() {
    return asyncIterable([
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 5, output_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 7 } },
    ]);
  }

  function build(
    opts: {
      source?: 'user' | 'org' | 'platform';
      recordAssistUsage?: jest.Mock;
      recorder?: AssistUsageRecorder;
      heartbeat?: ReturnType<typeof fakeCreditHeartbeat>;
      budgetGate?: Record<string, jest.Mock>;
      compactionUsage?: { inputTokens: number; outputTokens: number; cacheCreationTokens: number; cacheReadTokens: number };
    } = {},
  ) {
    repos = fakeRepoFactory();
    anthropicMock.messages.stream = jest.fn() as jest.Mock<unknown, [{ messages: unknown[]; model?: string }]>;
    const msg = repos.msg as unknown as { update: (where: { id: string }, partial: Record<string, unknown>) => Promise<unknown>; delete: (where: { id: string }) => Promise<unknown> };
    msg.update = (where, partial) => {
      const row = repos.messages.find((m) => m.id === where.id);
      if (row) Object.assign(row, partial);
      return Promise.resolve({ affected: row ? 1 : 0 });
    };
    // The abort branch deletes an assistant row that produced no blocks.
    msg.delete = (where) => {
      const idx = repos.messages.findIndex((m) => m.id === where.id);
      if (idx >= 0) repos.messages.splice(idx, 1);
      return Promise.resolve({ affected: idx >= 0 ? 1 : 0 });
    };

    const recordAssistUsage = opts.recordAssistUsage ?? jest.fn().mockResolvedValue('posted');
    const heartbeat = opts.heartbeat ?? fakeCreditHeartbeat();
    const budgetGate = {
      reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: 'credit-res-1' }),
      releaseCredits: jest.fn().mockResolvedValue(undefined),
      assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
      ...opts.budgetGate,
    };

    const svc = new AssistService(
      repos.conv as unknown as Repository<AssistConversation>,
      repos.conv as unknown as Repository<AssistConversation>,
      repos.msg as unknown as Repository<AssistMessage>,
      repos.msg as unknown as Repository<AssistMessage>,
      eventEmitter as unknown as KFEventEmitterV2,
      new CostCalculatorService(makeCache()),
      new CanvasSummaryService(),
      fakeFlowTemplateContext(),
      new AssistStreamService(),
      fakeFlowsService(),
      fakeTemplatesService(),
      {} as unknown as SecretRefsServiceP,
      { listManifests: () => [] },
      {} as unknown as ComponentAIMetadataServiceP,
      {} as unknown as ConnectorInstanceServiceP,
      fakeUserResolver({ status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-sonnet-5-6', apiKey: 'sk-test', baseUrl: null, source: opts.source ?? 'platform' }),
      {} as unknown as ConnectorRegistryServiceP,
      budgetGate as unknown as BudgetGate,
      fakeUserService(AUTHORIZED_ASSIST_PERMS),
      null as unknown as RunsEnqueueService,
      null as unknown as RunsQueryService,
      null as unknown as RunsRerunService,
      null as unknown as RunsCancelService,
      null as unknown as RunInspectorService,
      fakeAssistUndoService(),
      fakeAssistCompaction(opts.compactionUsage),
      nullOrgConfigRead,
      fakeOrgTitleService(),
      opts.recorder ?? fakeUsageRecorder(recordAssistUsage),
      heartbeat.asService,
      freeTurnLock,
    );
    spyBuildClient(svc, anthropicMock);
    return { svc, recordAssistUsage, budgetGate, heartbeat };
  }

  beforeEach(() => {
    eventEmitter.emit.mockClear();
  });

  it('keeps what token-svc does not take, without a word of the turn, and ends the answer before the post (D105)', async () => {
    const { recorder, kept, refuse } = recorderWithSlowTokenSvc();
    const { svc, budgetGate } = build({ source: 'platform', recorder });
    anthropicMock.messages.stream.mockReturnValueOnce(usageStream());
    const sink = fakeSink();
    const turn = svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'a private prompt' }, sink);
    while (kept.length === 0) await new Promise((r) => setTimeout(r, 5));
    expect(sink.events.map((e) => e.type)).toContain('done');
    const id = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT)?.id;
    expect(kept).toEqual([
      {
        orgId: 'org-1',
        name: 'assist_turn',
        occurredAt: expect.any(String) as string,
        llm: 'anthropic',
        model: 'claude-sonnet-5-6',
        inputTokens: '5',
        outputTokens: '2',
        cacheWriteTokens: '3',
        cacheReadTokens: '7',
        idempotencyKey: id,
        payer: { source: 'PLATFORM' },
        creditReservationId: 'credit-res-1',
        metadata: { surface: 'flow', conversationId: expect.any(String) as string, assistantMessageId: id, flowId: 'flow-1', assistPlatformKey: true },
      },
    ]);
    // The hold goes back after the post that names it.
    expect(budgetGate.releaseCredits).not.toHaveBeenCalled();
    refuse();
    await turn;
    expect(budgetGate.releaseCredits).toHaveBeenCalledWith('org-1', 'credit-res-1');
  });

  it('posts the turn totals with the assistant message id as the idempotency key', async () => {
    const { svc, recordAssistUsage } = build({ source: 'org' });
    anthropicMock.messages.stream.mockReturnValueOnce(usageStream());

    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, fakeSink());

    const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    expect(recordAssistUsage).toHaveBeenCalledTimes(1);
    expect(firstCallArg(recordAssistUsage)).toMatchObject({
      organizationId: 'org-1',
      eventName: 'assist_turn',
      idempotencyKey: assistantMsg?.id,
      source: 'org',
      provider: AssistProviderENUM.ANTHROPIC,
      modelId: 'claude-sonnet-5-6',
      usage: { inputTokens: 5, outputTokens: 2, cacheCreationTokens: 3, cacheReadTokens: 7 },
    });
  });

  // Site B: the compaction summary is a real provider call made inside the turn.
  // It has no durable row of its own, so it is billed as part of the turn — its
  // counters seed the totals rather than getting their own idempotency key. All
  // four counters must survive that fold, cache included.
  it("folds the compaction summary call's full usage — cache counters included — into the turn's POST", async () => {
    const { svc, recordAssistUsage } = build({
      source: 'org',
      compactionUsage: { inputTokens: 900, outputTokens: 120, cacheCreationTokens: 40, cacheReadTokens: 2000 },
    });
    anthropicMock.messages.stream.mockReturnValueOnce(usageStream());

    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, fakeSink());

    // Summary (900/120/40/2000) + the one dispatch iteration (5/2/3/7).
    expect(firstCallArg(recordAssistUsage)).toMatchObject({
      usage: { inputTokens: 905, outputTokens: 122, cacheCreationTokens: 43, cacheReadTokens: 2007 },
    });
  });

  // bryced ruling 2026-08-06: a BYO turn now takes the same pre-flight hold a
  // platform turn does, so it ALSO names it on the usage POST — settling to
  // net zero, since token-svc's BYO arm still prices the actual charge at $0.
  it('a BYO turn ALSO settles its hold by naming it on the usage POST, then releases it', async () => {
    const { svc, recordAssistUsage, budgetGate } = build({ source: 'org' });
    anthropicMock.messages.stream.mockReturnValueOnce(usageStream());

    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, fakeSink());

    expect(firstCallArg(recordAssistUsage)).toMatchObject({ source: 'org', creditReservationId: 'credit-res-1' });
    expect(budgetGate.releaseCredits).toHaveBeenCalledWith('org-1', 'credit-res-1');
  });

  it('a platform turn settles its hold by naming it on the usage POST, then releases it', async () => {
    const { svc, recordAssistUsage, budgetGate } = build({ source: 'platform' });
    anthropicMock.messages.stream.mockReturnValueOnce(usageStream());

    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, fakeSink());

    expect(firstCallArg(recordAssistUsage)).toMatchObject({ source: 'platform', creditReservationId: 'credit-res-1' });
    // Released unconditionally after the post. token-svc's release answers
    // `noop` for a hold its usage transaction already consumed, so this cannot
    // double-free — and it is what frees a hold whose POST failed.
    expect(budgetGate.releaseCredits).toHaveBeenCalledWith('org-1', 'credit-res-1');
  });

  it('sizes the credit hold for one ordinary response, so that few credits are enough to ask (svc-909-01)', async () => {
    const { svc, budgetGate } = build({ source: 'platform' });
    const calculate = jest.spyOn((svc as unknown as { cost: CostCalculatorService }).cost, 'calculate');
    anthropicMock.messages.stream.mockReturnValueOnce(usageStream());
    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, fakeSink());
    expect(calculate.mock.calls[0][0]).toMatchObject({ inputTokens: 8192, outputTokens: 4096 });
    expect(budgetGate.reserveCreditsForPlatformCost).toHaveBeenCalledTimes(1);
  });

  describe('a turn that spends more than its first hold (svc-909-01)', () => {
    const round = (outputTokens: number) =>
      asyncIterable([
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `tu-${Math.random()}`, name: AssistToolNameENUM.LIST_CATEGORIES, input: {} } },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 1000, output_tokens: outputTokens } },
      ]);
    const run = async (reserve: jest.Mock, rounds: number[]) => {
      const h = build({ source: 'platform', budgetGate: { reserveCreditsForPlatformCost: reserve } });
      for (const out of rounds) anthropicMock.messages.stream.mockReturnValueOnce(round(out));
      anthropicMock.messages.stream.mockReturnValueOnce(usageStream());
      const before = anthropicMock.messages.stream.mock.calls.length;
      const sink = fakeSink();
      await h.svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, sink);
      return { ...h, sink, requests: anthropicMock.messages.stream.mock.calls.length - before };
    };

    it('holds the difference before the next response, and releases every hold', async () => {
      const reserve = jest.fn().mockResolvedValueOnce({ reservationId: 'first' }).mockResolvedValueOnce({ reservationId: 'second' }).mockResolvedValueOnce({ reservationId: 'third' });
      const { budgetGate, heartbeat, recordAssistUsage, requests } = await run(reserve, [20_000, 10]);
      expect(requests).toBe(3);
      // The third response needs nearly the same as the second: the few cents more are held, not the sum again.
      const cents = reserve.mock.calls.map(([, amount]) => Number(amount));
      expect(cents[1]).toBeGreaterThan(cents[0]);
      expect(cents[2]).toBeLessThan(cents[0]);
      expect(reserve.mock.calls.map(([, , posture]) => posture as string)).toEqual(['deny', ...cents.slice(1).map(() => 'allow')]);
      expect(firstCallArg(recordAssistUsage)).toMatchObject({ creditReservationId: 'first', usage: { outputTokens: 20_012 } });
      expect(budgetGate.releaseCredits.mock.calls).toEqual([
        ['org-1', 'first'],
        ['org-1', 'second'],
        ['org-1', 'third'],
      ]);
      expect(heartbeat.stopped).toBe(3);
    });

    it('takes no further hold while the first covers it', async () => {
      const reserve = jest.fn().mockResolvedValue({ reservationId: 'first' });
      await run(reserve, []);
      expect(reserve).toHaveBeenCalledTimes(1);
    });

    it('ends when the credits do: no further response, what was used is recorded, and the person is told what is missing', async () => {
      const reserve = jest
        .fn()
        .mockResolvedValueOnce({ reservationId: 'first' })
        .mockRejectedValueOnce(
          new BudgetExceededException({
            code: 'BUDGET_EXCEEDED',
            blockedBy: TokenBudgetBlockerENUM.CREDITS,
            remaining: {},
            cap: {},
            currency: 'CREDITS',
            message: 'Not enough credits: up to 51 are set aside while this runs, and 3 are available',
            requiredCredits: '51',
          } as never),
        );
      const { sink, requests, recordAssistUsage, budgetGate } = await run(reserve, [20_000]);
      expect(requests).toBe(1);
      const error = sink.events.find((e) => e.type === 'error');
      expect(error).toMatchObject({ code: 'BUDGET_EXCEEDED', message: expect.stringMatching(/up to 51 .* 3 are available .*smaller model/) as string });
      expect(sink.events.at(-1)?.type).toBe('done');
      expect(firstCallArg(recordAssistUsage)).toMatchObject({ usage: { outputTokens: 20_000 } });
      expect(budgetGate.releaseCredits.mock.calls).toEqual([['org-1', 'first']]);
      const saved = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT)?.blocks as Array<Record<string, unknown>>;
      expect(saved.map((b) => b['kind'])).toEqual(expect.arrayContaining(['tool-call', 'tool-result']));
      expect(saved.at(-1)).toMatchObject({ kind: 'error', code: 'BUDGET_EXCEEDED' });
    });
  });

  it('heartbeats the credit hold for the life of the turn and stops it when the turn settles', async () => {
    const heartbeat = fakeCreditHeartbeat();
    const { svc } = build({ source: 'platform', heartbeat });
    anthropicMock.messages.stream.mockReturnValueOnce(usageStream());

    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, fakeSink());

    expect(heartbeat.started).toEqual([{ orgId: 'org-1', reservationId: 'credit-res-1' }]);
    expect(heartbeat.stopped).toBe(1);
  });

  // A hold that died under an active heartbeat had its capacity handed back and
  // may already belong to a DIFFERENT reservation — consuming it would settle
  // someone else's hold with this turn's charge. Drop the id; the charge still
  // lands (token-svc prices PLATFORM credits from actual cost, not from the
  // hold), only the netting is lost.
  it('drops a credit-hold id that died mid-turn — posts WITHOUT it rather than settling a reclaimed hold', async () => {
    const { svc, recordAssistUsage } = build({ source: 'platform', heartbeat: fakeCreditHeartbeat(false) });
    anthropicMock.messages.stream.mockReturnValueOnce(usageStream());

    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, fakeSink());

    const posted = firstCallArg(recordAssistUsage);
    expect(posted['creditReservationId']).toBeFalsy();
  });

  // An unpriceable model (or an unreadable peg) yields no credit hold. That is
  // token-svc's problem or ours, never the org's, so the turn proceeds — but the
  // credits GATE must not disappear along with the hold.
  it('falls back to the read-only credit gate when no credit hold could be taken', async () => {
    const { svc, recordAssistUsage, budgetGate } = build({
      source: 'platform',
      budgetGate: { reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: null }) },
    });
    anthropicMock.messages.stream.mockReturnValueOnce(usageStream());

    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, fakeSink());

    expect(budgetGate.assertCreditsAvailable).toHaveBeenCalledWith('org-1', 'deny');
    expect(firstCallArg(recordAssistUsage)['creditReservationId']).toBeFalsy();
  });

  it('does NOT call the read-only credit gate when a real hold was taken — the reserve subsumes it', async () => {
    const { svc, budgetGate } = build({ source: 'platform' });
    anthropicMock.messages.stream.mockReturnValueOnce(usageStream());

    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, fakeSink());

    expect(budgetGate.assertCreditsAvailable).not.toHaveBeenCalled();
  });

  it('meters a form-prompt suspend — the turn burned real tokens and its message row is durable', async () => {
    const { svc, recordAssistUsage } = build({ source: 'org' });
    anthropicMock.messages.stream.mockReturnValueOnce(
      asyncIterable([
        { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu-1', name: AssistToolNameENUM.REQUEST_USER_INPUT, input: { fields: [{ name: 'apiKey', label: 'API Key', kind: 'secret', required: true }] } } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 11, output_tokens: 4 } },
      ]),
    );

    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, fakeSink());

    expect(recordAssistUsage).toHaveBeenCalledTimes(1);
    expect(firstCallArg(recordAssistUsage)).toMatchObject({ usage: { inputTokens: 11, outputTokens: 4 } });
  });

  // A turn blocked at the budget gate never reached the provider: zero tokens,
  // nothing to bill. Posting a zero-token event would put a meaningless row in
  // the org's ledger for every blocked attempt.
  it('posts nothing when the turn burned no tokens (budget-blocked before the first stream)', async () => {
    const { svc, recordAssistUsage } = build({
      source: 'platform',
      budgetGate: {
        reserveCreditsForPlatformCost: jest.fn().mockRejectedValue(
          new BudgetExceededException({
            code: 'BUDGET_EXCEEDED',
            blockedBy: TokenBudgetBlockerENUM.CREDITS,
            remaining: { day: null, week: null, month: null, year: '0' },
            cap: { day: null, week: null, month: null, year: '0' },
            currency: 'CREDITS',
            message: 'Credit balance exhausted',
          }),
        ),
      },
    });

    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, fakeSink());

    expect(recordAssistUsage).not.toHaveBeenCalled();
  });

  // The provider bills every response it started, whatever became of the turn.
  describe('a turn that does not end well', () => {
    const goodRound = () =>
      asyncIterable([
        { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu-1', name: AssistToolNameENUM.LIST_CATEGORIES, input: {} } },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 100, output_tokens: 10 } },
      ]);
    const started = { type: 'message_start', message: { usage: { input_tokens: 30, output_tokens: 1 } } };
    const bothRounds = { inputTokens: 130, outputTokens: 11, cacheCreationTokens: 0, cacheReadTokens: 0 };

    async function run(h: ReturnType<typeof build>, sink = fakeSink()) {
      await h.svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, sink).catch(() => undefined);
      expect(h.recordAssistUsage).toHaveBeenCalledTimes(1);
      const posted = firstCallArg(h.recordAssistUsage);
      expect(posted).toMatchObject({ creditReservationId: 'credit-res-1' });
      // Metered first: a hold released before the post could not be settled by it.
      expect(h.recordAssistUsage.mock.invocationCallOrder[0]).toBeLessThan(h.budgetGate.releaseCredits.mock.invocationCallOrder[0]);
      return posted['usage'];
    }

    it('meters every round when the last one has no stop reason', async () => {
      const h = build({ source: 'platform' });
      anthropicMock.messages.stream.mockReturnValueOnce(goodRound()).mockReturnValueOnce(asyncIterable([started]));
      expect(await run(h)).toEqual(bothRounds);
    });

    it('meters every round when the last one breaks off', async () => {
      const h = build({ source: 'platform' });
      anthropicMock.messages.stream.mockReturnValueOnce(goodRound()).mockReturnValueOnce({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield started;
          throw new Error('connection reset');
        },
      });
      expect(await run(h)).toEqual(bothRounds);
    });

    it('meters every round when the client disconnects', async () => {
      const h = build({ source: 'platform' });
      const sink = fakeSink();
      anthropicMock.messages.stream.mockReturnValueOnce(goodRound()).mockReturnValueOnce(abortingStream(sink, started));
      expect(await run(h, sink)).toEqual(bothRounds);
    });

    // Anthropic reports the output at the end, OpenAI reports nothing before the end.
    it('charges what the vendor reported when the user stops a response, and notes an estimate of the rest', async () => {
      const seen = { type: 'content_block_delta', delta: { type: 'text_delta', text: 'x'.repeat(400) } };
      const stoppedAfter = async (...events: unknown[]) => {
        const h = build({ source: 'platform' });
        const sink = fakeSink();
        anthropicMock.messages.stream.mockReturnValueOnce({
          async *[Symbol.asyncIterator]() {
            for (const ev of events) yield await Promise.resolve(ev);
            sink.close();
            throw new Error('Request was aborted.');
          },
        });
        const charged = await run(h, sink);
        return { charged, estimate: (firstCallArg(h.recordAssistUsage)['metadata'] as Record<string, unknown>)['estimatedNotCharged'] as { inputTokens: number; outputTokens: number } };
      };

      const nothing = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };
      expect(await stoppedAfter(started, seen)).toEqual({ charged: { ...nothing, inputTokens: 30, outputTokens: 1 }, estimate: { inputTokens: 0, outputTokens: 99 } });
      const silent = await stoppedAfter(seen);
      expect(silent).toMatchObject({ charged: nothing, estimate: { outputTokens: 100 } });
      expect(silent.estimate.inputTokens).toBeGreaterThan(1000); // the system prompt and the tools
    });

    it('meters a disconnect in the first round, although no message is kept', async () => {
      const h = build({ source: 'platform' });
      const sink = fakeSink();
      anthropicMock.messages.stream.mockReturnValueOnce(abortingStream(sink, started));
      expect(await run(h, sink)).toMatchObject({ inputTokens: 30, outputTokens: 1 });
      expect(repos.messages.some((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT)).toBe(false);
    });

    it('meters every round when the last one stalls', async () => {
      jest.useFakeTimers();
      try {
        const h = build({ source: 'platform' });
        anthropicMock.messages.stream.mockReturnValueOnce(goodRound()).mockImplementationOnce(stallingStream(started));
        const usage = run(h);
        await jest.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS + 10);
        expect(await usage).toEqual(bothRounds);
      } finally {
        jest.useRealTimers();
      }
    });

    it('meters a turn whose message could not be saved', async () => {
      const h = build({ source: 'platform' });
      (repos.msg as unknown as { update: () => Promise<unknown> }).update = () => Promise.reject(new Error('db down'));
      anthropicMock.messages.stream.mockReturnValueOnce(usageStream());
      expect(await run(h)).toMatchObject({ inputTokens: 5, outputTokens: 2 });
    });
  });

  it('records a turn whose client is gone before the provider answered, and charges nothing', async () => {
    const { svc, recordAssistUsage } = build({ source: 'org' });
    const sink = fakeSink();
    anthropicMock.messages.stream.mockReturnValueOnce(abortingStream(sink));
    await svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, sink);
    expect(recordAssistUsage).toHaveBeenCalledTimes(1);
    expect(firstCallArg(recordAssistUsage)['usage']).toEqual({ inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 });
  });

  it('a failed usage post never breaks the turn — the reply still completes', async () => {
    const { svc } = build({ source: 'org', recordAssistUsage: jest.fn().mockResolvedValue('failed') });
    const sink = fakeSink();
    anthropicMock.messages.stream.mockReturnValueOnce(usageStream());

    await expect(svc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'hi' }, sink)).resolves.toBeUndefined();
    expect(sink.events.at(-1)?.type).toBe('done');
  });
});

describe('AssistService.buildProvider', () => {
  beforeEach(() => {
    assertPublicUrlAsyncMock.mockReset();
    assertPublicUrlAsyncMock.mockResolvedValue(undefined);
    resolveAndValidatePinnedTargetMock.mockReset();
    resolveAndValidatePinnedTargetMock.mockImplementation((rawUrl: string) => Promise.resolve({ url: rawUrl, addresses: [{ address: '203.0.113.10', family: 4 }] }));
  });

  it('returns an AnthropicProvider when a custom baseUrl is provided', async () => {
    const svc = newStubSvc();
    const provider = await svc.buildProvider({ provider: AssistProviderENUM.OLLAMA, apiKey: 'ollama', baseUrl: 'http://ollama.example.com:11434' });
    expect(provider).toBeInstanceOf(AnthropicProvider);
  });

  it('validates the baseUrl via resolveAndValidatePinnedTarget before constructing the client', async () => {
    // buildApiKeyClient (provider.factory.ts) is the actual baseUrl SSRF gate for
    // buildProvider — it calls resolveAndValidatePinnedTarget unconditionally
    // whenever a baseUrl is present (deployed-vs-dev strictness is decided INSIDE
    // that function via isDeployedEnv(), not by skipping the call). Force a
    // deployed env anyway so this test documents that the gate also fires there.
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const svc = newStubSvc();
      await svc.buildProvider({ provider: AssistProviderENUM.OLLAMA, apiKey: 'ollama', baseUrl: 'http://ollama.example.com:11434' });
      expect(resolveAndValidatePinnedTargetMock).toHaveBeenCalledWith('http://ollama.example.com:11434', 'baseUrl', true);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });

  it('SKIPS the baseUrl SSRF gate in dev so a local Ollama is reachable (ASSIST-OLLAMA-LOCAL)', async () => {
    // NODE_ENV=test (non-deployed): assertAssistBaseUrlAllowed skips the check.
    const svc = newStubSvc();
    const provider = await svc.buildProvider({ provider: AssistProviderENUM.OLLAMA, apiKey: 'ollama', baseUrl: 'http://localhost:11434' });
    expect(provider).toBeInstanceOf(AnthropicProvider);
    expect(assertPublicUrlAsyncMock).not.toHaveBeenCalled();
  });

  it('rejects a private-IP baseUrl in a DEPLOYED env (SSRF, P0.4) before constructing the client', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      // The real resolveAndValidatePinnedTarget throws this exact message for a
      // blocked target (see fetchPinned.ts) — reproduce it via the mock so the
      // test exercises buildProvider's propagation of that rejection without
      // depending on fetchPinned's live isBlockedIp classification.
      resolveAndValidatePinnedTargetMock.mockRejectedValueOnce(new Error('baseUrl: host not allowed'));
      const svc = newStubSvc();
      await expect(svc.buildProvider({ provider: AssistProviderENUM.OLLAMA, apiKey: 'ollama', baseUrl: 'http://169.254.169.254' })).rejects.toThrow(/host not allowed/i);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });

  it('does NOT call assertPublicUrlAsync when no baseUrl is supplied (default provider host)', async () => {
    const svc = newStubSvc();
    await svc.buildProvider({ provider: AssistProviderENUM.ANTHROPIC, apiKey: 'sk-ant-test', baseUrl: null });
    expect(assertPublicUrlAsyncMock).not.toHaveBeenCalled();
  });
});

describe('AssistService — resolveOrThrow returns baseUrl for Ollama', () => {
  it('propagates baseUrl from resolved config', async () => {
    const svc = newStubSvc();
    const fakeUserCfgSvc = {
      resolveForUser: jest.fn().mockResolvedValue({
        status: 'OK',
        provider: 'OLLAMA',
        modelId: 'gemma4:latest',
        apiKey: 'ollama',
        baseUrl: 'http://localhost:11434',
        source: 'user',
      }),
    } as unknown as AssistUserConfigService;
    svc.setAssistUserConfigForTest(fakeUserCfgSvc);
    const result = await svc.resolveOrThrow('org-1', 'user-1');
    expect(result).toMatchObject({ provider: 'OLLAMA', baseUrl: 'http://localhost:11434' });
  });
});

// ─── toNeutralMessages omits empty user content (ASMISC-14) ──────────────────
describe('AssistService — toNeutralMessages (ASMISC-14)', () => {
  // Private method; cast a stub service to reach it.
  type WithToNeutral = { toNeutralMessages: (rows: AssistMessage[]) => Array<{ role: string; content: unknown }> };
  function toMessages(rows: AssistMessage[]): Array<{ role: string; content: unknown }> {
    const svc = newStubSvc() as unknown as WithToNeutral;
    return svc.toNeutralMessages(rows);
  }

  it('skips a TOOL row whose only block is an error (no empty user message)', () => {
    const rows = [
      { role: AssistMessageRoleENUM.USER, blocks: [{ kind: 'text', text: 'hi' }] },
      { role: AssistMessageRoleENUM.TOOL, blocks: [{ kind: 'error', code: 'x', message: 'boom' }] },
    ] as unknown as AssistMessage[];
    const out = toMessages(rows);
    // The user text survives (as a neutral text block); the error-only TOOL row produces NO message.
    expect(out).toEqual([{ role: 'user', content: [{ kind: 'text', text: 'hi' }] }]);
    // Specifically: no empty-content message that would 400 once serialized to the wire.
    expect(out.some((m) => Array.isArray(m.content) && (m.content as unknown[]).length === 0)).toBe(false);
  });

  it('still emits a TOOL row that carries a real tool-result', () => {
    const rows = [{ role: AssistMessageRoleENUM.TOOL, blocks: [{ kind: 'tool-result', callId: 'c1', result: { ok: true } }] }] as unknown as AssistMessage[];
    const out = toMessages(rows);
    expect(out).toHaveLength(1);
    expect(out[0].role).toBe('user');
    expect((out[0].content as unknown[]).length).toBe(1);
  });

  it('#9: pairs a request_user_input form-submission tool_result with the request_user_input tool_use id (not the form uuid)', () => {
    const rows = [
      { role: AssistMessageRoleENUM.USER, blocks: [{ kind: 'text', text: 'connect slack' }] },
      {
        role: AssistMessageRoleENUM.ASSISTANT,
        blocks: [
          // request_user_input tool_use — its id is what the wire must pair against
          { kind: 'tool-call', callId: 'tu-1', toolName: 'request_user_input', args: {} },
          // the form-prompt carries its OWN uuid, distinct from the tool_use id
          { kind: 'form-prompt', callId: 'form-uuid', form: { title: 't', description: 'd', submitLabel: 's', fields: [] } },
        ],
      },
      { role: AssistMessageRoleENUM.TOOL, blocks: [{ kind: 'form-submission', callId: 'form-uuid', values: { slackConnector: 'inst-1' } }] },
    ] as unknown as AssistMessage[];

    const out = toMessages(rows);

    const assistant = out.find((m) => m.role === 'assistant');
    const toolUse = (assistant?.content as Array<{ kind: string; id?: string }>).find((b) => b.kind === 'tool_use');
    expect(toolUse?.id).toBe('tu-1');

    // The form-submission's tool_result MUST pair with the tool_use id (tu-1), not
    // the form's own uuid — otherwise the serialized wire has an orphaned tool_result.
    const toolResultMsg = out.find((m) => m.role === 'user' && Array.isArray(m.content) && (m.content as Array<{ kind: string }>).some((b) => b.kind === 'tool_result'));
    const toolResult = (toolResultMsg?.content as Array<{ kind: string; toolUseId?: string }>).find((b) => b.kind === 'tool_result');
    expect(toolResult?.toolUseId).toBe('tu-1');
  });

  it('pairs a submitted form with its own call when the form was called between other tools', () => {
    const form = { title: 't', description: 'd', submitLabel: 's', fields: [] };
    const rows = [
      {
        role: AssistMessageRoleENUM.ASSISTANT,
        blocks: [
          { kind: 'tool-call', callId: 'before', toolName: 'list_components', args: {} },
          { kind: 'tool-call', callId: 'form-call', toolName: 'request_user_input', args: {} },
          { kind: 'tool-call', callId: 'after', toolName: 'list_components', args: {} },
          { kind: 'tool-result', callId: 'before', result: [] },
          { kind: 'form-prompt', callId: 'form-uuid', form },
        ],
      },
      { role: AssistMessageRoleENUM.TOOL, blocks: [{ kind: 'form-submission', callId: 'form-uuid', values: { a: '1' } }] },
    ] as unknown as AssistMessage[];
    expect(toMessages(rows).at(-1)).toEqual({ role: 'user', content: [{ kind: 'tool_result', toolUseId: 'form-call', content: '{"a":"1"}' }] });
  });

  it('replays a failed tool-result with isError:true and a success without it', () => {
    const rows = [
      { role: AssistMessageRoleENUM.TOOL, blocks: [{ kind: 'tool-result', callId: 'c-fail', result: { error: { code: 'tool_error', message: 'boom' } }, isError: true }] },
      { role: AssistMessageRoleENUM.TOOL, blocks: [{ kind: 'tool-result', callId: 'c-ok', result: { ok: true } }] },
    ] as unknown as AssistMessage[];
    const out = toMessages(rows);
    const results = out.flatMap((m) => (Array.isArray(m.content) ? (m.content as Array<{ kind: string; toolUseId?: string; isError?: boolean }>) : [])).filter((b) => b.kind === 'tool_result');
    const fail = results.find((b) => b.toolUseId === 'c-fail');
    const ok = results.find((b) => b.toolUseId === 'c-ok');
    expect(fail?.isError).toBe(true);
    expect(ok?.isError).toBeUndefined();
  });
});

// ─── per-turn RBAC gate (Task 5 + Task 6) ────────────────────────────────────
//
// These two describe blocks exercise the per-tool RBAC enforcement added in the
// per-tool-RBAC slice. The fake tool carries `requiredPermissions:
// PermissionENUM.FLOW_EXECUTE`. We inject it via `assistToolsOverride` (the same
// mechanism as the outputSchema / tool-result-redaction suites above).

describe('AssistService — per-turn permission cache (Task 5)', () => {
  // A real tool that requires FLOW_EXECUTE to invoke.
  const handlerSpy = jest.fn().mockResolvedValue({ ok: true });
  const permGatedTool: RegistryTools[number] = {
    name: AssistToolNameENUM.LIST_CATEGORIES, // reuse an existing name so the manifest builder doesn't complain
    description: 'test',
    inputSchema: z.object({}),
    outputSchema: null as unknown as z.ZodTypeAny,
    mcpReadOnly: false,
    surfaces: ['flow'] as const,
    requiredPermissions: PermissionENUM.FLOW_EXECUTE,
    handler: handlerSpy,
  };

  beforeAll(() => {
    assistToolsOverride = [permGatedTool];
  });

  afterAll(() => {
    assistToolsOverride = null;
    jest.resetModules();
  });

  it.each([
    ['one that is taken away counts at once (svc-1008-02)', () => Promise.resolve([{ organizationId: 'org-1', permissions: [PermissionENUM.FLOW_EDIT] }]), 'tool_permission_denied'],
    ['a tool does not run when they cannot be read (svc-1015-11)', () => Promise.reject(new Error('connection lost')), 'svc could not check whether you may use it'],
  ])('the rights are read from the primary for each of two tools: %s', async (_name, second, refusal) => {
    jest.resetModules();
    const { AssistService: LocalAssistService } = await import('./assist.service.js');
    const repos = fakeRepoFactory();
    const eventEmitter = { emit: jest.fn() };
    const msg = repos.msg as unknown as { update: (where: { id: string }, partial: Record<string, unknown>) => Promise<unknown> };
    msg.update = (where, partial) => {
      const row = repos.messages.find((m) => m.id === where.id);
      if (row) Object.assign(row, partial);
      return Promise.resolve({ affected: row ? 1 : 0 });
    };
    const userSvc = fakeUserService([{ organizationId: 'org-1', permissions: [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_EXECUTE] }]);
    const computeSpy = jest.spyOn(userSvc, 'computeUserPermissions');
    // The start of the turn and the first tool, then the second.
    const first = [{ organizationId: 'org-1', permissions: [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_EXECUTE] }];
    computeSpy.mockResolvedValueOnce(first).mockResolvedValueOnce(first).mockImplementationOnce(second);

    const localSvc = new LocalAssistService(
      repos.conv as unknown as Repository<AssistConversation>,
      repos.conv as unknown as Repository<AssistConversation>,
      repos.msg as unknown as Repository<AssistMessage>,
      repos.msg as unknown as Repository<AssistMessage>,
      eventEmitter as unknown as KFEventEmitterV2,
      new CostCalculatorService(makeCache()),
      new CanvasSummaryService(),
      fakeFlowTemplateContext(),
      new AssistStreamService(),
      fakeFlowsService(),
      fakeTemplatesService(),
      {} as unknown as SecretRefsServiceP,
      { listManifests: () => [] },
      {} as unknown as ComponentAIMetadataServiceP,
      {} as unknown as ConnectorInstanceServiceP,
      defaultOkUserResolver,
      {} as unknown as ConnectorRegistryServiceP,
      {
        reserve: jest.fn().mockResolvedValue({ reservationId: null, warningTriggered: false }),
        release: jest.fn().mockResolvedValue(undefined),
        assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
        // Every turn now reserves regardless of funding source (bryced ruling
        // 2026-08-06) — these generic helper mocks don't exercise the credit
        // gate itself, so a fail-open null-id response keeps them on the same
        // "proceeds normally, falls back to the read-only check" path they took
        // before the hoist.
        reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: null }),
        releaseCredits: jest.fn().mockResolvedValue(undefined),
      } as unknown as BudgetGate,
      userSvc,
      null as unknown as RunsEnqueueService,
      null as unknown as RunsQueryService,
      null as unknown as RunsRerunService,
      null as unknown as RunsCancelService,
      null as unknown as RunInspectorService,
      fakeAssistUndoService(),
      fakeAssistCompaction(),
      nullOrgConfigRead,
      fakeOrgTitleService(),
      fakeUsageRecorder(),
      fakeCreditHeartbeat().asService,
      freeTurnLock,
    );

    const anthropicMockPerms = {
      messages: {
        stream: jest
          .fn()
          // First iteration: TWO tool calls in one batch
          .mockReturnValueOnce(
            asyncIterable([
              { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu-perm-a', name: AssistToolNameENUM.LIST_CATEGORIES, input: {} } },
              { type: 'content_block_stop', index: 0 },
              { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu-perm-b', name: AssistToolNameENUM.LIST_CATEGORIES, input: {} } },
              { type: 'content_block_stop', index: 1 },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } },
            ]),
          )
          // Second iteration: final text so the loop terminates
          .mockReturnValueOnce(
            asyncIterable([
              { type: 'content_block_delta', delta: { type: 'text_delta', text: 'done' } },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 5, output_tokens: 2 } },
            ]),
          ),
      },
    };
    spyBuildClient(localSvc, anthropicMockPerms);

    handlerSpy.mockClear();
    const sink = { events: [] as unknown[], emit: jest.fn(), close: jest.fn() };
    await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'list' }, sink);

    const primary = (repos.msg as unknown as { manager: EntityManager }).manager;
    // And before the model is asked again: only a tool is refused, the turn goes on (svc-1015-09).
    expect(computeSpy.mock.calls).toEqual(Array.from({ length: 4 }, () => ['user-1', primary]));
    expect(handlerSpy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(sink.emit.mock.calls)).toContain(refusal);
    expect(anthropicMockPerms.messages.stream).toHaveBeenCalledTimes(2);
  });
});

describe('AssistService — per-tool RBAC gate (Task 6)', () => {
  const handlerSpy6 = jest.fn().mockResolvedValue({ ok: true });
  const permGatedTool6: RegistryTools[number] = {
    name: AssistToolNameENUM.LIST_CATEGORIES,
    description: 'test',
    inputSchema: z.object({}),
    outputSchema: null as unknown as z.ZodTypeAny,
    mcpReadOnly: false,
    surfaces: ['flow'] as const,
    requiredPermissions: PermissionENUM.FLOW_EXECUTE,
    handler: handlerSpy6,
  };

  beforeAll(() => {
    assistToolsOverride = [permGatedTool6];
  });

  afterAll(() => {
    assistToolsOverride = null;
    jest.resetModules();
  });

  function buildRbacSvc(perms: UserPermissionEntryDTO[]) {
    // Re-import AssistService inside the test so the mock factory picks up
    // the current assistToolsOverride (same technique as outputSchema suite).
    return import('./assist.service.js').then(({ AssistService: LocalAssistService }) => {
      const repos = fakeRepoFactory();
      const eventEmitter = { emit: jest.fn() };
      const msg = repos.msg as unknown as { update: (where: { id: string }, partial: Record<string, unknown>) => Promise<unknown> };
      msg.update = (where, partial) => {
        const row = repos.messages.find((m) => m.id === where.id);
        if (row) Object.assign(row, partial);
        return Promise.resolve({ affected: row ? 1 : 0 });
      };
      const localSvc = new LocalAssistService(
        repos.conv as unknown as Repository<AssistConversation>,
        repos.conv as unknown as Repository<AssistConversation>,
        repos.msg as unknown as Repository<AssistMessage>,
        repos.msg as unknown as Repository<AssistMessage>,
        eventEmitter as unknown as KFEventEmitterV2,
        new CostCalculatorService(makeCache()),
        new CanvasSummaryService(),
        fakeFlowTemplateContext(),
        new AssistStreamService(),
        fakeFlowsService(),
        fakeTemplatesService(),
        {} as unknown as SecretRefsServiceP,
        { listManifests: () => [] },
        {} as unknown as ComponentAIMetadataServiceP,
        {} as unknown as ConnectorInstanceServiceP,
        defaultOkUserResolver,
        {} as unknown as ConnectorRegistryServiceP,
        {
          reserve: jest.fn().mockResolvedValue({ reservationId: null, warningTriggered: false }),
          release: jest.fn().mockResolvedValue(undefined),
          assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
          // Every turn now reserves regardless of funding source (bryced ruling
          // 2026-08-06) — these generic helper mocks don't exercise the credit
          // gate itself, so a fail-open null-id response keeps them on the same
          // "proceeds normally, falls back to the read-only check" path they took
          // before the hoist.
          reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: null }),
          releaseCredits: jest.fn().mockResolvedValue(undefined),
        } as unknown as BudgetGate,
        fakeUserService(perms),
        null as unknown as RunsEnqueueService,
        null as unknown as RunsQueryService,
        null as unknown as RunsRerunService,
        null as unknown as RunsCancelService,
        null as unknown as RunInspectorService,
        fakeAssistUndoService(),
        fakeAssistCompaction(),
        nullOrgConfigRead,
        fakeOrgTitleService(),
        fakeUsageRecorder(),
        fakeCreditHeartbeat().asService,
        freeTurnLock,
      );
      return { localSvc, repos };
    });
  }

  function makeFinalStream() {
    return asyncIterable([
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'done' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 5, output_tokens: 2 } },
    ]);
  }

  it('(a) actor WITHOUT required permission → handler NOT called, tool_permission_denied emitted', async () => {
    jest.resetModules();
    const { localSvc, repos } = await buildRbacSvc([{ organizationId: 'org-1', permissions: [PermissionENUM.FLOW_EDIT] }]);

    const anthropicMockDenied = {
      messages: {
        stream: jest
          .fn()
          // First iteration: tool call requiring FLOW_EXECUTE
          .mockReturnValueOnce(
            asyncIterable([
              { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu-denied', name: AssistToolNameENUM.LIST_CATEGORIES, input: {} } },
              { type: 'content_block_stop', index: 0 },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } },
            ]),
          )
          // Second iteration: LLM sees the permission-denied result and responds
          .mockReturnValueOnce(makeFinalStream()),
      },
    };
    spyBuildClient(localSvc, anthropicMockDenied);

    handlerSpy6.mockClear();
    const sinkEvents: Array<{ type: string; [k: string]: unknown }> = [];
    const sink = { events: sinkEvents, emit: (e: { type: string; [k: string]: unknown }) => sinkEvents.push(e), close: jest.fn() };
    await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'list' }, sink);

    // Handler must NOT have been called.
    expect(handlerSpy6).not.toHaveBeenCalled();

    // A tool-result SSE event with the permission-denied error must have been emitted.
    const toolResultEvent = sinkEvents.find((e) => e.type === 'tool-result') as { result?: { error?: { code?: string } } } | undefined;
    expect(toolResultEvent).toBeDefined();
    expect(toolResultEvent!.result?.error?.code).toBe('tool_permission_denied');

    // The persisted assistant message must also carry the tool-result block with the error.
    const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    const toolResultBlock = (assistantMsg?.blocks as Array<{ kind: string; result?: { error?: { code?: string } } }>).find((b) => b.kind === 'tool-result');
    expect(toolResultBlock?.result?.error?.code).toBe('tool_permission_denied');

    // Turn must complete cleanly.
    expect(sinkEvents.at(-1)?.type).toBe('done');
  });

  it('(b) actor WITH required permission → handler called once', async () => {
    jest.resetModules();
    const { localSvc } = await buildRbacSvc([{ organizationId: 'org-1', permissions: [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_EXECUTE] }]);

    const anthropicMockAllowed = {
      messages: {
        stream: jest
          .fn()
          .mockReturnValueOnce(
            asyncIterable([
              { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu-allowed', name: AssistToolNameENUM.LIST_CATEGORIES, input: {} } },
              { type: 'content_block_stop', index: 0 },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } },
            ]),
          )
          .mockReturnValueOnce(makeFinalStream()),
      },
    };
    spyBuildClient(localSvc, anthropicMockAllowed);

    handlerSpy6.mockClear();
    const sink = { events: [] as unknown[], emit: jest.fn(), close: jest.fn() };
    await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'list' }, sink);

    // Handler must have been called exactly once (the actor has FLOW_EXECUTE).
    expect(handlerSpy6).toHaveBeenCalledTimes(1);
  });
});

// ─── getOrCreateActive uses the WRITER for the constrained-insert gate (ASMISC-3) ─

describe('AssistService — getOrCreateActive uses the writer (ASMISC-3)', () => {
  it('existence check in getOrCreateActive queries convRepo (write), not convRepoRead', async () => {
    // ASMISC-3 reversal of #13b: the pre-write existence check gates the
    // partial-unique INSERT, so it MUST read the writer (replica lag would
    // otherwise let two callers both miss the active row → 23505 → 500).
    const convWrite = {
      findOne: jest.fn().mockResolvedValue(null), // nothing found → triggers create path
      save: jest.fn().mockResolvedValue({ id: 'c-new', organizationId: 'org-1', flowId: 'flow-1', createdByUserId: 'u-1', greeted: false, archived: false, createdAt: new Date(), updatedAt: new Date() }),
    };
    const convRead = {
      findOne: jest.fn(),
    };
    const msgWrite = {
      save: jest.fn().mockResolvedValue({ id: 'm-1', conversationId: 'c-new', organizationId: 'org-1', role: AssistMessageRoleENUM.ASSISTANT, blocks: [], createdAt: new Date(), inputTokens: null, outputTokens: null, costUsd: null, modelId: null }),
    };
    const msgRead = { find: jest.fn().mockResolvedValue([]) };
    const eventEmitter = { emit: jest.fn() };

    const svcUnderTest = new AssistService(
      convWrite as unknown as Repository<AssistConversation>, // convRepo (write)
      convRead as unknown as Repository<AssistConversation>, // convRepoRead
      msgWrite as unknown as Repository<AssistMessage>, // msgRepo (write)
      msgRead as unknown as Repository<AssistMessage>, // msgRepoRead
      eventEmitter as unknown as KFEventEmitterV2,
      {} as unknown as CostCalculatorService,
      {} as unknown as CanvasSummaryService,
      fakeFlowTemplateContext(),
      {} as unknown as AssistStreamService,
      fakeFlowsService(),
      fakeTemplatesService(),
      {} as unknown as SecretRefsServiceP,
      { listManifests: () => [] },
      {} as unknown as ComponentAIMetadataServiceP,
      {} as unknown as ConnectorInstanceServiceP,
      defaultOkUserResolver,
      {} as unknown as ConnectorRegistryServiceP,
      null as unknown as BudgetGate,
      null as unknown as UserService,
      null as unknown as RunsEnqueueService,
      null as unknown as RunsQueryService,
      null as unknown as RunsRerunService,
      null as unknown as RunsCancelService,
      null as unknown as RunInspectorService,
      fakeAssistUndoService(),
      fakeAssistCompaction(),
      nullOrgConfigRead,
      fakeOrgTitleService(),
      fakeUsageRecorder(),
      fakeCreditHeartbeat().asService,
      freeTurnLock,
    );

    // greet() → getOrCreateActive() → findOne on the WRITER
    await svcUnderTest.greet('org-1', 'flow-1', 'u-1');

    expect(convWrite.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { organizationId: 'org-1', flowId: 'flow-1', archived: false } }));
    // The read replica must NOT be used for the constrained-insert existence gate.
    expect(convRead.findOne).not.toHaveBeenCalled();
  });
});

// ─── Consequence confirmation gate (U4) ────────────────────────────────────────
//
// A consequential tool (run_flow{mode:'prod'}) must SUSPEND with a
// confirmation-required block on the first turn (NOT invoke), then on
// confirm:true invoke EXACTLY ONCE feeding the real result back, and on
// confirm:false NOT invoke (feeding the model { declined: true }). A
// non-consequential call (mode:'test' → consequenceFor undefined) invokes
// immediately. Same assistToolsOverride harness as the RBAC / outputSchema suites.

describe('AssistService — consequence confirmation gate (U4)', () => {
  // A fake consequential run tool. `consequenceFor` returns 'confirm' ONLY for
  // mode:'prod'; mode:'test' is benign (returns undefined → no confirmation).
  const handlerSpyU4 = jest.fn().mockResolvedValue({ runId: 'run-xyz', status: 'STARTED' });
  const confSummarySpy = jest.fn((args: { mode: string }) => ({ title: 'Run flow in prod', detail: `mode=${args.mode}` }));
  const consequentialTool: RegistryTools[number] & {
    consequenceFor: (a: { mode: string }) => 'confirm' | undefined;
    confirmationSummary: (a: { mode: string }) => { title: string; detail: string };
  } = {
    name: AssistToolNameENUM.RUN_FLOW,
    description: 'run the flow',
    inputSchema: z.object({ mode: z.enum(['test', 'prod']) }),
    outputSchema: null as unknown as z.ZodTypeAny,
    mcpReadOnly: false,
    surfaces: ['flow'] as const,
    requiredPermissions: PermissionENUM.FLOW_EXECUTE,
    handler: handlerSpyU4,
    consequenceFor: (a: { mode: string }) => (a.mode === 'prod' ? 'confirm' : undefined),
    confirmationSummary: confSummarySpy,
  };

  beforeAll(() => {
    assistToolsOverride = [consequentialTool];
  });

  afterAll(() => {
    assistToolsOverride = null;
    jest.resetModules();
  });

  // Builds a fresh SUT against a fresh in-memory repo + fake Anthropic client.
  // The actor holds FLOW_EXECUTE so the RBAC gate (which runs before the
  // confirmation gate) never short-circuits.
  async function buildConfirmSvc() {
    const { AssistService: LocalAssistService } = await import('./assist.service.js');
    const repos = fakeRepoFactory();
    const eventEmitter = { emit: jest.fn() };
    const msg = repos.msg as unknown as { update: (where: { id: string }, partial: Record<string, unknown>) => Promise<unknown> };
    msg.update = (where, partial) => {
      const row = repos.messages.find((m) => m.id === where.id);
      if (row) Object.assign(row, partial);
      return Promise.resolve({ affected: row ? 1 : 0 });
    };
    const localSvc = new LocalAssistService(
      repos.conv as unknown as Repository<AssistConversation>,
      repos.conv as unknown as Repository<AssistConversation>,
      repos.msg as unknown as Repository<AssistMessage>,
      repos.msg as unknown as Repository<AssistMessage>,
      eventEmitter as unknown as KFEventEmitterV2,
      new CostCalculatorService(makeCache()),
      new CanvasSummaryService(),
      fakeFlowTemplateContext(),
      new AssistStreamService(),
      fakeFlowsService(),
      fakeTemplatesService(),
      {} as unknown as SecretRefsServiceP,
      { listManifests: () => [] },
      {} as unknown as ComponentAIMetadataServiceP,
      {} as unknown as ConnectorInstanceServiceP,
      defaultOkUserResolver,
      {} as unknown as ConnectorRegistryServiceP,
      {
        reserve: jest.fn().mockResolvedValue({ reservationId: null, warningTriggered: false }),
        release: jest.fn().mockResolvedValue(undefined),
        assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
        // Every turn now reserves regardless of funding source (bryced ruling
        // 2026-08-06) — these generic helper mocks don't exercise the credit
        // gate itself, so a fail-open null-id response keeps them on the same
        // "proceeds normally, falls back to the read-only check" path they took
        // before the hoist.
        reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: null }),
        releaseCredits: jest.fn().mockResolvedValue(undefined),
      } as unknown as BudgetGate,
      fakeUserService([{ organizationId: 'org-1', permissions: [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_EXECUTE] }]),
      null as unknown as RunsEnqueueService,
      null as unknown as RunsQueryService,
      null as unknown as RunsRerunService,
      null as unknown as RunsCancelService,
      null as unknown as RunInspectorService,
      fakeAssistUndoService(),
      fakeAssistCompaction(),
      nullOrgConfigRead,
      fakeOrgTitleService(),
      fakeUsageRecorder(),
      fakeCreditHeartbeat().asService,
      freeTurnLock,
    );
    return { localSvc, repos };
  }

  // A stream that emits a single run_flow tool_use with the given mode, then stops.
  function runFlowToolStream(callId: string, mode: 'test' | 'prod') {
    return asyncIterable([
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: callId, name: AssistToolNameENUM.RUN_FLOW, input: { mode } } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
  }
  function finalTextStream(text = 'done') {
    return asyncIterable([
      { type: 'content_block_delta', delta: { type: 'text_delta', text } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 5, output_tokens: 2 } },
    ]);
  }
  function recordingSink() {
    const events: Array<{ type: string; [k: string]: unknown }> = [];
    return { events, emit: (e: { type: string; [k: string]: unknown }) => events.push(e), close: jest.fn() };
  }
  // Typed accessor for the `messages` arg of the Nth anthropic.messages.stream call.
  type StreamMsg = { role: string; content: unknown };
  function streamCallMessages(stream: jest.Mock, callIndex: number): StreamMsg[] {
    const call = stream.mock.calls[callIndex] as [{ messages: StreamMsg[] }];
    return call[0].messages;
  }

  it('(1) consequential call (mode:prod) SUSPENDS with confirmation-required, handler NOT called', async () => {
    jest.resetModules();
    const { localSvc, repos } = await buildConfirmSvc();
    const anthropic = { messages: { stream: jest.fn().mockReturnValueOnce(runFlowToolStream('tu-prod', 'prod')) } };
    spyBuildClient(localSvc, anthropic);

    handlerSpyU4.mockClear();
    confSummarySpy.mockClear();
    const sink = recordingSink();
    await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'run it in prod' }, sink);

    // Handler must NOT have run on the first turn.
    expect(handlerSpyU4).not.toHaveBeenCalled();
    // A confirmation-required SSE event must have fired with the summary.
    const confEvent = sink.events.find((e) => e.type === 'confirmation-required') as { callId?: string; toolName?: string; summary?: { title?: string } } | undefined;
    expect(confEvent).toBeDefined();
    expect(confEvent!.callId).toBe('tu-prod');
    expect(confEvent!.toolName).toBe(AssistToolNameENUM.RUN_FLOW);
    expect(confEvent!.summary?.title).toBe('Run flow in prod');
    // confirmationSummary was consulted with the parsed args.
    expect(confSummarySpy).toHaveBeenCalledWith({ mode: 'prod' }, expect.anything());
    // The persisted assistant message carries a confirmation-required block.
    const assistantMsg = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    const confBlock = (assistantMsg?.blocks as Array<{ kind: string; callId?: string; askedAt?: string }>).find((b) => b.kind === 'confirmation-required');
    expect(confBlock?.callId).toBe('tu-prod');
    // The time limit of a debugging loop leaves out what comes after it (svc-011-03).
    expect(Date.now() - Date.parse(confBlock!.askedAt!)).toBeLessThan(60_000);
    // Turn closed cleanly.
    expect(sink.events.at(-1)?.type).toBe('done');
    // Only one LLM stream call (suspend before the loop re-streams).
    expect(anthropic.messages.stream).toHaveBeenCalledTimes(1);
  });

  // SVC-BUG-164: on confirm-resume the suspended call is reconstructed from the PERSISTED
  // (redacted) tool-call block. A non-secret arg value that redactSecretsDeep redacted to the
  // sentinel must NOT be replayed as the literal placeholder — the resume refuses with a
  // tool_error and does NOT invoke the handler (no silent post-approval corruption).
  it('(1b) SVC-BUG-164: confirm-resume refuses when a persisted arg was redacted — handler NOT called', async () => {
    jest.resetModules();
    const { localSvc, repos } = await buildConfirmSvc();
    const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890';
    // Turn 1: run_flow{prod} carrying an extra high-entropy value; the persisted tool-call block
    // redacts it to the sentinel. (The fake tool's schema strips the extra field at dispatch, but
    // the persisted block args come from redactSecretsDeep(RAW input).)
    const turn1 = asyncIterable([
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu-red', name: AssistToolNameENUM.RUN_FLOW, input: { mode: 'prod', extId: secret } } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_start', message: { usage: { input_tokens: 3, output_tokens: 1 } } },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
      { type: 'message_stop' },
    ]);
    const anthropic = { messages: { stream: jest.fn().mockReturnValueOnce(turn1).mockReturnValueOnce(finalTextStream('ack')) } };
    spyBuildClient(localSvc, anthropic);
    handlerSpyU4.mockClear();

    // Turn 1 — suspends for confirmation; the tool-call block persists with the redacted arg.
    await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'run prod with an id' }, recordingSink());
    const asst = repos.messages.find((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    const toolCall = (asst?.blocks as Array<{ kind: string; args?: { extId?: string } }>).find((b) => b.kind === 'tool-call');
    expect(toolCall?.args?.extId).toBe('[REDACTED]');

    // Turn 2 — confirm. Resume must REFUSE (redacted_arg_replay) and NOT invoke the handler.
    const sink2 = recordingSink();
    await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { formSubmission: { callId: 'tu-red', values: { __confirmation: true, confirmed: true } as unknown as Record<string, never> } }, sink2);
    expect(handlerSpyU4).not.toHaveBeenCalled();
    const refusal = sink2.events.find((e) => e.type === 'tool-result' && (e as { result?: { error?: { code?: string } } }).result?.error?.code === 'redacted_arg_replay');
    expect(refusal).toBeDefined();
  });

  it.each([true, false])('an answered confirmation is refused, whatever the second answer is (confirmed: %s) (svc-012-01, svc-013-01)', async (confirmed) => {
    jest.resetModules();
    const { localSvc, repos } = await buildConfirmSvc();
    const anthropic = { messages: { stream: jest.fn().mockReturnValueOnce(runFlowToolStream('tu-prod', 'prod')).mockReturnValueOnce(finalTextStream('Run started.')) } };
    spyBuildClient(localSvc, anthropic);
    handlerSpyU4.mockClear();
    const answer = (yes: boolean) => localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { formSubmission: { callId: 'tu-prod', values: { __confirmation: true, confirmed: yes } as unknown as Record<string, never> } }, recordingSink());
    await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'run it in prod' }, recordingSink());
    await answer(true);
    const stored = repos.messages.length;

    await expect(answer(confirmed)).rejects.toMatchObject({ response: { code: 'already_answered' } });
    expect(handlerSpyU4).toHaveBeenCalledTimes(1);
    expect(repos.messages).toHaveLength(stored);
  });

  it.each([
    ['credits cannot be checked', 'BUDGET_CHECK_UNAVAILABLE'],
    ['credits are used up', 'BUDGET_EXCEEDED'],
    ['the assistant is switched off for a moment', null],
  ] as const)('a confirmation is not used up while %s: given again, it runs the tool (svc-924-02)', async (_when, code) => {
    jest.resetModules();
    // The service is loaded anew, so its exception classes must be too.
    const exceeded = await import('../../budget/exceptions/budgetExceeded.exception.js');
    const unavailable = await import('../../budget/exceptions/budgetGateUnavailable.exception.js');
    const { localSvc, repos } = await buildConfirmSvc();
    const anthropic = { messages: { stream: jest.fn().mockReturnValueOnce(runFlowToolStream('tu-prod', 'prod')).mockReturnValueOnce(finalTextStream('Run started.')) } };
    spyBuildClient(localSvc, anthropic);
    handlerSpyU4.mockClear();
    const answer = (sink = recordingSink()) => localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { formSubmission: { callId: 'tu-prod', values: { __confirmation: true, confirmed: true } as unknown as Record<string, never> } }, sink).then(() => sink);
    await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'run it in prod' }, recordingSink());
    const stored = repos.messages.length;

    const inner = localSvc as unknown as { budgetGate: BudgetGate; resolveOrThrow: () => Promise<unknown> };
    if (code) {
      const refusal = code === 'BUDGET_EXCEEDED' ? new exceeded.BudgetExceededException({ message: 'Out of credits' } as never) : new unavailable.BudgetGateUnavailableException('credit_reserve');
      const gone = jest.spyOn(inner.budgetGate, 'reserveCreditsForPlatformCost').mockRejectedValueOnce(refusal);
      const sink = await answer();
      expect(gone).toHaveBeenCalled();
      expect(sink.events.filter((e) => e.type === 'error')).toEqual([expect.objectContaining({ code })]);
      expect(sink.events.some((e) => e.type === 'form-submission')).toBe(false);
    } else {
      jest.spyOn(inner, 'resolveOrThrow').mockRejectedValueOnce(new Error('assist_disabled'));
      await expect(answer()).rejects.toThrow('assist_disabled');
    }
    expect(repos.messages).toHaveLength(stored);
    expect(handlerSpyU4).not.toHaveBeenCalled();

    await answer();
    expect(handlerSpyU4).toHaveBeenCalledTimes(1);
  });

  it('a second answer gives back the credits that it had reserved (svc-924-02)', async () => {
    jest.resetModules();
    const { localSvc } = await buildConfirmSvc();
    const anthropic = { messages: { stream: jest.fn().mockReturnValueOnce(runFlowToolStream('tu-prod', 'prod')).mockReturnValueOnce(finalTextStream('Run started.')) } };
    spyBuildClient(localSvc, anthropic);
    const answer = () => localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { formSubmission: { callId: 'tu-prod', values: { __confirmation: true, confirmed: true } as unknown as Record<string, never> } }, recordingSink());
    await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'run it in prod' }, recordingSink());
    await answer();
    const gate = (localSvc as unknown as { budgetGate: BudgetGate }).budgetGate;
    jest.spyOn(gate, 'reserveCreditsForPlatformCost').mockResolvedValueOnce({ reservationId: 'hold-2' });
    const released = jest.spyOn(gate, 'releaseCredits');
    await expect(answer()).rejects.toMatchObject({ response: { code: 'already_answered' } });
    expect(released).toHaveBeenLastCalledWith('org-1', 'hold-2');
  });

  it('(2) resume confirmed:true → handler invoked EXACTLY ONCE and its real result is fed to the model', async () => {
    jest.resetModules();
    const { localSvc, repos } = await buildConfirmSvc();
    const anthropic = {
      messages: {
        stream: jest
          .fn()
          // Turn 1: suspend on run_flow{prod}
          .mockReturnValueOnce(runFlowToolStream('tu-prod', 'prod'))
          // Turn 2 (resume): model gets the real result and replies with text
          .mockReturnValueOnce(finalTextStream('Run started.')),
      },
    };
    spyBuildClient(localSvc, anthropic);

    handlerSpyU4.mockClear();
    // Turn 1 — suspend.
    await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'run it in prod' }, recordingSink());
    expect(handlerSpyU4).not.toHaveBeenCalled();

    // Turn 2 — confirm.
    const sink2 = recordingSink();
    await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { formSubmission: { callId: 'tu-prod', values: { __confirmation: true, confirmed: true } as unknown as Record<string, never> } }, sink2);

    // Handler ran EXACTLY ONCE (the confirmed re-dispatch).
    expect(handlerSpyU4).toHaveBeenCalledTimes(1);
    expect(handlerSpyU4).toHaveBeenCalledWith({ mode: 'prod' }, expect.anything());

    // The REAL result must have been fed back to Anthropic on the resumed turn:
    // the second stream call's messages must end with a tool_result for tu-prod
    // whose content carries the handler's return value.
    const secondCallMessages = streamCallMessages(anthropic.messages.stream, 1);
    const lastUser = [...secondCallMessages].reverse().find((m) => m.role === 'user');
    const toolResult = (lastUser!.content as Array<{ type: string; tool_use_id?: string; content?: string }>).find((c) => c.type === 'tool_result' && c.tool_use_id === 'tu-prod');
    expect(toolResult).toBeDefined();
    expect(toolResult!.content).toContain('run-xyz');
    expect(toolResult!.content).not.toContain('__confirmation');

    // Anthropic pairing invariant: across the resumed turn's messages, the
    // suspended call must appear as EXACTLY ONE tool_use (replayed from turn 1)
    // and EXACTLY ONE tool_result (produced by the pre-step). A double tool_use
    // (e.g. if the replay AND the pre-step both emitted one) would 400 the real API.
    const countBlocks = (type: string) =>
      secondCallMessages.reduce((acc, m) => {
        if (!Array.isArray(m.content)) return acc;
        return acc + (m.content as Array<{ type: string; tool_use_id?: string; id?: string }>).filter((c) => c.type === type && (c.tool_use_id === 'tu-prod' || c.id === 'tu-prod')).length;
      }, 0);
    expect(countBlocks('tool_use')).toBe(1);
    expect(countBlocks('tool_result')).toBe(1);

    // The resumed assistant message persisted a real tool-result block (not declined).
    const assistantMsgs = repos.messages.filter((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    const resumedBlocks = assistantMsgs.at(-1)?.blocks as Array<{ kind: string; callId?: string; result?: unknown }>;
    const resultBlock = resumedBlocks.find((b) => b.kind === 'tool-result' && b.callId === 'tu-prod');
    expect((resultBlock?.result as { runId?: string }).runId).toBe('run-xyz');
    expect(sink2.events.at(-1)?.type).toBe('done');
  });

  it('(orphan backstop) a persisted tool_use with no tool_result is paired with a synthetic result before sending — degrades gracefully instead of 400ing the turn', async () => {
    jest.resetModules();
    const { localSvc, repos } = await buildConfirmSvc();

    // Reproduce the wedge: an active FLOW conversation whose history holds an
    // ORPHANED tool_use — an assistant request_user_input tool-call whose
    // form-submission/tool-result was never persisted (the secret-from-form
    // durable write failed). Replayed verbatim this would 400 every turn.
    repos.conversations.push({
      id: 'conv-wedge',
      organizationId: 'org-1',
      flowId: 'flow-1',
      createdByUserId: 'user-1',
      greeted: true,
      archived: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await repos.msg.save({ id: 'm-u1', conversationId: 'conv-wedge', organizationId: 'org-1', role: AssistMessageRoleENUM.USER, blocks: [{ kind: 'text', text: 'help me set up my API key' }] });
    await repos.msg.save({ id: 'm-a1', conversationId: 'conv-wedge', organizationId: 'org-1', role: AssistMessageRoleENUM.ASSISTANT, blocks: [{ kind: 'tool-call', callId: 'toolu_orphan', toolName: 'request_user_input', args: {} }] });

    const anthropic = { messages: { stream: jest.fn().mockReturnValueOnce(finalTextStream('All set.')) } };
    spyBuildClient(localSvc, anthropic);

    const sink = recordingSink();
    await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'never mind, what else can you do?' }, sink);

    // Every tool_use sent to Anthropic must have a matching tool_result — the
    // orphaned toolu_orphan is backstopped with a synthetic result.
    const sent = streamCallMessages(anthropic.messages.stream, 0);
    const blocksOf = (m: StreamMsg): Array<{ type: string; id?: string; tool_use_id?: string; text?: string }> => (Array.isArray(m.content) ? (m.content as Array<{ type: string; id?: string; tool_use_id?: string; text?: string }>) : []);
    const toolUseIds = sent.flatMap((m) =>
      blocksOf(m)
        .filter((b) => b.type === 'tool_use')
        .map((b) => b.id),
    );
    const toolResultIds = sent.flatMap((m) =>
      blocksOf(m)
        .filter((b) => b.type === 'tool_result')
        .map((b) => b.tool_use_id),
    );
    expect(toolUseIds).toContain('toolu_orphan');
    for (const id of toolUseIds) expect(toolResultIds).toContain(id);

    // The user's new text is preserved (folded into the repaired user turn).
    const flatText = sent.flatMap((m) =>
      Array.isArray(m.content)
        ? blocksOf(m)
            .filter((b) => b.type === 'text')
            .map((b) => b.text)
        : typeof m.content === 'string'
          ? [m.content]
          : [],
    );
    expect(flatText).toContain('never mind, what else can you do?');

    // Turn completed cleanly — no unhandled dispatch error.
    expect(sink.events.at(-1)?.type).toBe('done');
  });

  it('(3) resume confirmed:false → handler NOT invoked, model receives { declined: true }', async () => {
    jest.resetModules();
    const { localSvc } = await buildConfirmSvc();
    const anthropic = {
      messages: {
        stream: jest.fn().mockReturnValueOnce(runFlowToolStream('tu-prod', 'prod')).mockReturnValueOnce(finalTextStream('Okay, cancelled.')),
      },
    };
    spyBuildClient(localSvc, anthropic);

    handlerSpyU4.mockClear();
    await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'run it in prod' }, recordingSink());

    const sink2 = recordingSink();
    await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { formSubmission: { callId: 'tu-prod', values: { __confirmation: true, confirmed: false } as unknown as Record<string, never> } }, sink2);

    // Handler must NOT have run.
    expect(handlerSpyU4).not.toHaveBeenCalled();

    // The model received a { declined: true } tool_result for tu-prod.
    const secondCallMessages = streamCallMessages(anthropic.messages.stream, 1);
    const lastUser = [...secondCallMessages].reverse().find((m) => m.role === 'user');
    const toolResult = (lastUser!.content as Array<{ type: string; tool_use_id?: string; content?: string }>).find((c) => c.type === 'tool_result' && c.tool_use_id === 'tu-prod');
    expect(toolResult).toBeDefined();
    expect(toolResult!.content).toContain('declined');
    expect(sink2.events.at(-1)?.type).toBe('done');
  });

  it('(4) non-consequential call (mode:test → consequenceFor undefined) invokes immediately, no confirmation', async () => {
    jest.resetModules();
    const { localSvc } = await buildConfirmSvc();
    const anthropic = {
      messages: {
        stream: jest.fn().mockReturnValueOnce(runFlowToolStream('tu-test', 'test')).mockReturnValueOnce(finalTextStream('Test run done.')),
      },
    };
    spyBuildClient(localSvc, anthropic);

    handlerSpyU4.mockClear();
    const sink = recordingSink();
    await localSvc.sendUserMessage('org-1', 'flow-1', 'user-1', { text: 'run a test' }, sink);

    // Handler invoked immediately on the first turn.
    expect(handlerSpyU4).toHaveBeenCalledTimes(1);
    expect(handlerSpyU4).toHaveBeenCalledWith({ mode: 'test' }, expect.anything());
    // No confirmation-required SSE event.
    expect(sink.events.find((e) => e.type === 'confirmation-required')).toBeUndefined();
    expect(sink.events.at(-1)?.type).toBe('done');
  });
});

// ─── Autonomy backstop gate (B1 fix-loop) ────────────────────────────────────
//
// When the model has already issued DEFAULT_AUTONOMY_CAPS.maxSelfDrivenRuns (3)
// test-mode run_flow calls since the last fresh USER message, a 4th attempt must
// be blocked before the handler (enqueue) is called. The tool-result block and
// SSE event must carry { error: { code: 'autonomy_cap_reached' } }.
//
// Harness: reuse the assistToolsOverride pattern (same as U4 confirmation gate).
// The fake run_flow handler is a spy — if the backstop works, it is never called.
// Pre-seed repos.messages with a USER message + 3 ASSISTANT messages (each with
// a tool-call block for run_flow/test) to simulate a 3-run debug loop, then
// drive a 4th run_flow{mode:'test'} turn.

describe('AssistService — autonomy backstop gate (B1)', () => {
  const handlerSpyB1 = jest.fn().mockResolvedValue({ flowRunId: 'run-b1', status: 'STARTED' });
  const runFlowToolB1: RegistryTools[number] = {
    name: AssistToolNameENUM.RUN_FLOW,
    description: 'run the flow',
    inputSchema: z.object({ mode: z.enum(['test', 'prod']).default('test'), inputs: z.record(z.string(), z.unknown()).optional() }),
    outputSchema: null as unknown as z.ZodTypeAny,
    mcpReadOnly: false,
    surfaces: ['flow'] as const,
    requiredPermissions: PermissionENUM.FLOW_EXECUTE,
    handler: handlerSpyB1,
  };

  beforeAll(() => {
    assistToolsOverride = [runFlowToolB1];
  });

  afterAll(() => {
    assistToolsOverride = null;
    jest.resetModules();
  });

  it('blocks the 4th self-driven test run within one turn, does NOT call handler, emits autonomy_cap_reached', async () => {
    // Strategy: drive all 4 run_flow{mode:'test'} calls within a SINGLE
    // sendUserMessage dispatch loop (no prior seeded history). The blocks array
    // accumulates tool-call entries during each iteration. After 3 successful
    // runs (iters 0-2), the 4th run_flow's tool-call block is pushed into
    // `blocks` by the loop (before dispatch), making count = 4 > 3 → BLOCKED.
    // This directly exercises the `assessSelfDrivenRuns(history, blocks, …)` gate
    // in dispatchOneTool, confirming:
    //   (a) handler NOT called on the 4th attempt
    //   (b) tool-result with autonomy_cap_reached emitted + persisted
    jest.resetModules();
    const { AssistService: LocalAssistService } = await import('./assist.service.js');
    const repos = fakeRepoFactory();
    const eventEmitter = { emit: jest.fn() };
    const msg = repos.msg as unknown as { update: (where: { id: string }, partial: Record<string, unknown>) => Promise<unknown> };
    msg.update = (where, partial) => {
      const row = repos.messages.find((m) => m.id === where.id);
      if (row) Object.assign(row, partial);
      return Promise.resolve({ affected: row ? 1 : 0 });
    };

    // Build the SUT. Actor holds FLOW_EXECUTE so the RBAC gate passes.
    const localSvc = new LocalAssistService(
      repos.conv as unknown as Repository<AssistConversation>,
      repos.conv as unknown as Repository<AssistConversation>,
      repos.msg as unknown as Repository<AssistMessage>,
      repos.msg as unknown as Repository<AssistMessage>,
      eventEmitter as unknown as KFEventEmitterV2,
      new CostCalculatorService(makeCache()),
      new CanvasSummaryService(),
      fakeFlowTemplateContext(),
      new AssistStreamService(),
      fakeFlowsService(),
      fakeTemplatesService(),
      {} as unknown as SecretRefsServiceP,
      { listManifests: () => [] },
      {} as unknown as ComponentAIMetadataServiceP,
      {} as unknown as ConnectorInstanceServiceP,
      defaultOkUserResolver,
      {} as unknown as ConnectorRegistryServiceP,
      {
        reserve: jest.fn().mockResolvedValue({ reservationId: null, warningTriggered: false }),
        release: jest.fn().mockResolvedValue(undefined),
        assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
        // Every turn now reserves regardless of funding source (bryced ruling
        // 2026-08-06) — these generic helper mocks don't exercise the credit
        // gate itself, so a fail-open null-id response keeps them on the same
        // "proceeds normally, falls back to the read-only check" path they took
        // before the hoist.
        reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: null }),
        releaseCredits: jest.fn().mockResolvedValue(undefined),
      } as unknown as BudgetGate,
      fakeUserService([{ organizationId: 'org-b1', permissions: [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_EXECUTE] }]),
      null as unknown as RunsEnqueueService,
      null as unknown as RunsQueryService,
      null as unknown as RunsRerunService,
      null as unknown as RunsCancelService,
      null as unknown as RunInspectorService,
      fakeAssistUndoService(),
      fakeAssistCompaction(),
      nullOrgConfigRead,
      fakeOrgTitleService(),
      fakeUsageRecorder(),
      fakeCreditHeartbeat().asService,
      freeTurnLock,
    );

    // Fake LLM: emits run_flow{mode:'test'} 4 times (one per loop iteration).
    // Runs 1–3 succeed (handler allowed); run 4 should be blocked by the backstop.
    // After the backstop fires, the model receives autonomy_cap_reached and sends
    // a final text reply to close the turn.
    function runFlowIterStream(callId: string) {
      return asyncIterable([
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: callId, name: AssistToolNameENUM.RUN_FLOW, input: { mode: 'test' } } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } },
      ]);
    }
    const anthropicB1 = {
      messages: {
        stream: jest
          .fn()
          .mockReturnValueOnce(runFlowIterStream('tu-run-1')) // iter 0 → run 1 (allowed)
          .mockReturnValueOnce(runFlowIterStream('tu-run-2')) // iter 1 → run 2 (allowed)
          .mockReturnValueOnce(runFlowIterStream('tu-run-3')) // iter 2 → run 3 (allowed)
          .mockReturnValueOnce(runFlowIterStream('tu-run-4')) // iter 3 → run 4 (BLOCKED)
          .mockReturnValueOnce(
            // model acknowledges the cap and summarizes. Declarative on purpose
            // (not a trailing '?') — this test is about the autonomy backstop gate,
            // not F5's settle-nudge; an interrogative close would (correctly) fire
            // the F5 nudge and require a 6th mocked provider call here, which is
            // orthogonal to what this test asserts.
            asyncIterable([
              { type: 'content_block_delta', delta: { type: 'text_delta', text: "I have reached the test-run limit. Let me know how you'd like to proceed." } },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 15, output_tokens: 10 } },
            ]),
          ),
      },
    };
    spyBuildClient(localSvc, anthropicB1);

    handlerSpyB1.mockClear();
    const sinkEvents: Array<{ type: string; [k: string]: unknown }> = [];
    const sink = {
      events: sinkEvents,
      emit: (e: { type: string; [k: string]: unknown }) => sinkEvents.push(e),
      close: jest.fn(),
    };

    await localSvc.sendUserMessage('org-b1', 'flow-b1', 'user-b1', { text: 'run the flow' }, sink);

    // (1) Handler called 3 times (runs 1–3 passed) but NOT the 4th time.
    expect(handlerSpyB1).toHaveBeenCalledTimes(3);

    // (2) The tool-result SSE event for tu-run-4 must carry autonomy_cap_reached.
    const toolResultEvent = sinkEvents.find((e) => e.type === 'tool-result' && (e as { callId?: string }).callId === 'tu-run-4') as { result?: { error?: { code?: string } } } | undefined;
    expect(toolResultEvent).toBeDefined();
    expect(toolResultEvent!.result?.error).toMatchObject({ code: 'autonomy_cap_reached', message: expect.stringContaining('the automatic test-run limit (3)') as unknown });

    // (3) The persisted assistant message carries the autonomy_cap_reached tool-result block.
    const assistantMsgs = repos.messages.filter((m) => (m.role as AssistMessageRoleENUM) === AssistMessageRoleENUM.ASSISTANT);
    const blocksWithCapResult = assistantMsgs.flatMap((m) => m.blocks as Array<{ kind: string; callId?: string; result?: { error?: { code?: string } } }>).filter((b) => b.kind === 'tool-result' && b.callId === 'tu-run-4');
    expect(blocksWithCapResult).toHaveLength(1);
    expect(blocksWithCapResult[0].result?.error?.code).toBe('autonomy_cap_reached');

    // (4) Turn completed cleanly.
    expect(sinkEvents.at(-1)?.type).toBe('done');
  });
});

// ─── B1: auto-apply bypass for propose_flow_fix under consent (Task 5) ─────────
//
// (a) When an active begin_autonomous_fix consent is present in the turn-chain AND
//     propose_flow_fix contains only set_field changes, the confirmation-required
//     gate MUST be skipped and the handler runs directly.
// (b) When there is no active consent, the same propose_flow_fix MUST still suspend
//     with a confirmation-required block (the old gate is unchanged).
//
// Harness: uses assistToolsOverride to inject two fake tools —
//   BEGIN_AUTONOMOUS_FIX (returns { started: true } so consent is active), and
//   PROPOSE_FLOW_FIX with consequence:'confirm' and a spy handler.
// The consent is seeded as a persisted ASSISTANT message (tool-call block) +
// TOOL message (tool-result block with { started: true }) so
// isAutonomousFixConsentActive(history, []) returns true when the session loads it.

describe('AssistService — B1 auto-apply bypass (Task 5)', () => {
  const proposeHandlerSpy = jest.fn().mockResolvedValue({ applied: 1 });
  const fakeBeginAutonomousFix: RegistryTools[number] & { consequence: 'confirm' } = {
    name: AssistToolNameENUM.BEGIN_AUTONOMOUS_FIX,
    description: 'begin autonomous fix session',
    inputSchema: z.object({ rationale: z.string().min(1) }),
    outputSchema: null as unknown as z.ZodTypeAny,
    mcpReadOnly: false,
    surfaces: ['flow'] as const,
    requiredPermissions: PermissionENUM.FLOW_EDIT,
    // consequence is 'confirm', handler returns { started: true }
    consequence: 'confirm' as const,
    handler: jest.fn().mockResolvedValue({ started: true }),
  };
  const fakeProposeFlowFix: RegistryTools[number] & {
    consequence: 'confirm';
    confirmationSummary: (a: unknown) => { title: string; detail: string };
  } = {
    name: AssistToolNameENUM.PROPOSE_FLOW_FIX,
    description: 'propose a fix',
    inputSchema: z.object({
      rationale: z.string().min(1),
      changes: z.array(z.object({ kind: z.literal('set_field'), vertexId: z.string(), fieldName: z.string(), value: z.unknown() })).min(1),
    }),
    outputSchema: null as unknown as z.ZodTypeAny,
    mcpReadOnly: false,
    surfaces: ['flow'] as const,
    requiredPermissions: PermissionENUM.FLOW_EDIT,
    consequence: 'confirm',
    confirmationSummary: (_a: unknown) => ({ title: 'Apply fix', detail: 'fix detail' }),
    handler: proposeHandlerSpy,
  };

  beforeAll(() => {
    assistToolsOverride = [fakeBeginAutonomousFix, fakeProposeFlowFix];
  });

  afterAll(() => {
    assistToolsOverride = null;
    jest.resetModules();
  });

  async function buildBypassSvc(opts?: { components?: unknown; flowsService?: ReturnType<typeof fakeFlowsService> }) {
    const { AssistService: LocalAssistService } = await import('./assist.service.js');
    const repos = fakeRepoFactory();
    const eventEmitter = { emit: jest.fn() };
    const msg = repos.msg as unknown as { update: (where: { id: string }, partial: Record<string, unknown>) => Promise<unknown> };
    msg.update = (where, partial) => {
      const row = repos.messages.find((m) => m.id === where.id);
      if (row) Object.assign(row, partial);
      return Promise.resolve({ affected: row ? 1 : 0 });
    };
    const localSvc = new LocalAssistService(
      repos.conv as unknown as Repository<AssistConversation>,
      repos.conv as unknown as Repository<AssistConversation>,
      repos.msg as unknown as Repository<AssistMessage>,
      repos.msg as unknown as Repository<AssistMessage>,
      eventEmitter as unknown as KFEventEmitterV2,
      new CostCalculatorService(makeCache()),
      new CanvasSummaryService(),
      fakeFlowTemplateContext(),
      new AssistStreamService(),
      opts?.flowsService ?? fakeFlowsService(),
      fakeTemplatesService(),
      {} as unknown as SecretRefsServiceP,
      (opts?.components ?? { listManifests: () => [] }) as unknown as ComponentsServiceP,
      {} as unknown as ComponentAIMetadataServiceP,
      {} as unknown as ConnectorInstanceServiceP,
      defaultOkUserResolver,
      {} as unknown as ConnectorRegistryServiceP,
      {
        reserve: jest.fn().mockResolvedValue({ reservationId: null, warningTriggered: false }),
        release: jest.fn().mockResolvedValue(undefined),
        assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
        // Every turn now reserves regardless of funding source (bryced ruling
        // 2026-08-06) — these generic helper mocks don't exercise the credit
        // gate itself, so a fail-open null-id response keeps them on the same
        // "proceeds normally, falls back to the read-only check" path they took
        // before the hoist.
        reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: null }),
        releaseCredits: jest.fn().mockResolvedValue(undefined),
      } as unknown as BudgetGate,
      fakeUserService([{ organizationId: 'org-bypass', permissions: [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EXECUTE] }]),
      null as unknown as RunsEnqueueService,
      null as unknown as RunsQueryService,
      null as unknown as RunsRerunService,
      null as unknown as RunsCancelService,
      null as unknown as RunInspectorService,
      fakeAssistUndoService(),
      fakeAssistCompaction(),
      nullOrgConfigRead,
      fakeOrgTitleService(),
      fakeUsageRecorder(),
      fakeCreditHeartbeat().asService,
      freeTurnLock,
    );
    return { localSvc, repos };
  }

  // Seed the SUSPENDED turn-1 state of a begin_autonomous_fix consent: a USER ask
  // and an ASSISTANT message carrying the tool-call + confirmation-required block.
  // The test then drives the REAL resume by submitting the confirmation (a TOOL-role
  // form-submission, which does NOT break the consent window), so the dispatch
  // pre-step re-invokes begin_autonomous_fix and pushes its { started: true } result
  // onto the resume turn's blocks — exactly as production does (tool-results live on
  // ASSISTANT messages / currentBlocks, never TOOL). Returns the consent callId so the
  // test can confirm that exact pending call. Mirrors the run_flow{prod} confirm test.
  function seedConsentHistory(repos: ReturnType<typeof fakeRepoFactory>, convId: string, orgId: string): string {
    const consentCallId = 'call-consent-1';
    repos.messages.push({
      id: 'msg-consent-user',
      conversationId: convId,
      organizationId: orgId,
      role: AssistMessageRoleENUM.USER,
      blocks: [{ kind: 'text', text: 'fix the flow autonomously' }],
      createdAt: new Date(Date.now() - 5000),
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      modelId: null,
    });
    repos.messages.push({
      id: 'msg-consent-assistant',
      conversationId: convId,
      organizationId: orgId,
      role: AssistMessageRoleENUM.ASSISTANT,
      blocks: [
        { kind: 'tool-call', callId: consentCallId, toolName: AssistToolNameENUM.BEGIN_AUTONOMOUS_FIX, args: { rationale: 'fix the failing node' } },
        { kind: 'confirmation-required', callId: consentCallId, toolName: AssistToolNameENUM.BEGIN_AUTONOMOUS_FIX, summary: { title: 'Fix this flow autonomously?', detail: '' } },
      ],
      createdAt: new Date(Date.now() - 4000),
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      modelId: null,
    });
    return consentCallId;
  }

  // Stream that emits a propose_flow_fix with one set_field change
  function proposeFixStream(callId: string) {
    return asyncIterable([
      {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          id: callId,
          name: AssistToolNameENUM.PROPOSE_FLOW_FIX,
          input: { rationale: 'fix it', changes: [{ kind: 'set_field', vertexId: 'v1', fieldName: 'url', value: 'https://example.com' }] },
        },
      },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
  }

  it('(a) propose_flow_fix with set_field + active consent → auto-applies (no confirmation-required, handler called)', async () => {
    jest.resetModules();
    // Provide a components manifest so fixTargetsSecretField can verify the
    // 'url' field is non-secret (STRING) and allow the auto-apply bypass.
    const components = {
      listManifests: () => [{ componentId: 'http.request', displayName: 'HTTP', inputs: [{ name: 'url', type: InputTypeENUM.STRING }], outputs: [] }],
    };
    const flowsService = {
      getById: (_o: string, flowId: string) => Promise.resolve({ id: flowId, flowVersionId: 'v1', data: { nodes: [{ id: 'v1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'http.request' } }], edges: [] }, basedOnTemplateId: null }),
      graphsSavedSince: () => Promise.resolve([]),
      graphOfVersion: () => Promise.resolve(null),
      currentVersion: () => Promise.resolve(null),
      updateData: () => Promise.resolve({ flowVersionId: 'v2', triggerSecrets: [] }),
      publish: () => Promise.resolve({ publishedVersionId: 'v1', publishedVersionNumber: 1, publishedAt: new Date() }),
    };
    const { localSvc, repos } = await buildBypassSvc({ components, flowsService: flowsService as unknown as ReturnType<typeof fakeFlowsService> });

    // Seed a conversation with active consent in history.
    const conv = await repos.conv.save({
      id: 'conv-bypass',
      organizationId: 'org-bypass',
      flowId: 'flow-bypass',
      createdByUserId: 'user-bypass',
      greeted: false,
      archived: false,
    });
    const consentCallId = seedConsentHistory(repos, conv.id, 'org-bypass');

    const anthropicBypass = {
      messages: {
        stream: jest
          .fn()
          // First iteration: propose_flow_fix with set_field changes (should auto-apply)
          .mockReturnValueOnce(proposeFixStream('call-fix-1'))
          // Second iteration: model gets the result and sends final text
          .mockReturnValueOnce(
            asyncIterable([
              { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Fix applied.' } },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 5, output_tokens: 3 } },
            ]),
          ),
      },
    };
    spyBuildClient(localSvc, anthropicBypass);

    proposeHandlerSpy.mockClear();
    const sinkEvents: Array<{ type: string; [k: string]: unknown }> = [];
    const sink = { events: sinkEvents, emit: (e: { type: string; [k: string]: unknown }) => sinkEvents.push(e), close: jest.fn() };

    // Resume by CONFIRMING begin_autonomous_fix (a TOOL-role form-submission — does not
    // break the consent window). The pre-step re-invokes begin_autonomous_fix (→ started:true
    // on this turn's blocks); the model then emits propose_flow_fix, which must auto-apply.
    await localSvc.sendUserMessage('org-bypass', 'flow-bypass', 'user-bypass', { formSubmission: { callId: consentCallId, values: { __confirmation: true, confirmed: true } as unknown as Record<string, never> } }, sink);

    // (1) NO confirmation-required block for the FIX (begin_autonomous_fix was already
    // confirmed via the resume; propose_flow_fix auto-applied → no new card).
    expect(sinkEvents.find((e) => e.type === 'confirmation-required')).toBeUndefined();

    // (2) Handler WAS called (fix applied directly, no gate suspension).
    expect(proposeHandlerSpy).toHaveBeenCalledTimes(1);

    // (3) Turn completed cleanly.
    expect(sinkEvents.at(-1)?.type).toBe('done');
  });

  it('(b) propose_flow_fix with set_field + NO consent → confirmation-required gate runs (suspend)', async () => {
    jest.resetModules();
    const { localSvc, repos } = await buildBypassSvc();

    // Seed a conversation with a USER message but NO consent — a fresh question.
    const conv = await repos.conv.save({
      id: 'conv-no-consent',
      organizationId: 'org-bypass',
      flowId: 'flow-bypass',
      createdByUserId: 'user-bypass',
      greeted: false,
      archived: false,
    });
    repos.messages.push({
      id: 'msg-user-fresh',
      conversationId: conv.id,
      organizationId: 'org-bypass',
      role: AssistMessageRoleENUM.USER,
      blocks: [{ kind: 'text', text: 'please fix my flow' }],
      createdAt: new Date(Date.now() - 2000),
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      modelId: null,
    });

    const anthropicNoConsent = {
      messages: {
        stream: jest
          .fn()
          // Single iteration: propose_flow_fix without any prior consent
          .mockReturnValueOnce(proposeFixStream('call-fix-nc')),
      },
    };
    spyBuildClient(localSvc, anthropicNoConsent);

    proposeHandlerSpy.mockClear();
    const sinkEvents: Array<{ type: string; [k: string]: unknown }> = [];
    const sink = { events: sinkEvents, emit: (e: { type: string; [k: string]: unknown }) => sinkEvents.push(e), close: jest.fn() };

    await localSvc.sendUserMessage('org-bypass', 'flow-bypass', 'user-bypass', { text: 'please fix my flow' }, sink);

    // (1) A confirmation-required event MUST have been emitted (gate ran).
    expect(sinkEvents.find((e) => e.type === 'confirmation-required')).toBeDefined();

    // (2) Handler was NOT called — the turn suspended before invoking.
    expect(proposeHandlerSpy).not.toHaveBeenCalled();

    // (3) Turn ends with done (suspend path still finalizes cleanly).
    expect(sinkEvents.at(-1)?.type).toBe('done');
  });

  it('(c) propose_flow_fix that REBINDS a CONNECTOR_INSTANCE input + active consent → NOT auto-applied; confirmation-required gate runs (LOW-1)', async () => {
    jest.resetModules();
    // A components manifest with a CONNECTOR_INSTANCE input, and a flow whose v1
    // node uses that component — so the fix's set_field on `connection` is a
    // connector rebind, which is excluded from the autonomous auto-apply bypass.
    const components = {
      listManifests: () => [{ componentId: 'slack.post_message', displayName: 'Slack', inputs: [{ name: 'connection', type: InputTypeENUM.CONNECTOR_INSTANCE }], outputs: [] }],
    };
    const flowsService = {
      getById: (_o: string, flowId: string) =>
        Promise.resolve({ id: flowId, flowVersionId: 'v1', data: { nodes: [{ id: 'v1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'slack.post_message' } }], edges: [] }, basedOnTemplateId: null }),
      graphsSavedSince: () => Promise.resolve([]),
      graphOfVersion: () => Promise.resolve(null),
      currentVersion: () => Promise.resolve(null),
      updateData: () => Promise.resolve({ flowVersionId: 'v2', triggerSecrets: [] }),
      publish: () => Promise.resolve({ publishedVersionId: 'v1', publishedVersionNumber: 1, publishedAt: new Date() }),
    };
    // The default fakeFlowsService infers data.nodes as never[]; this test
    // deliberately seeds a populated graph, so assert the richer shape.
    const { localSvc, repos } = await buildBypassSvc({ components, flowsService: flowsService as unknown as ReturnType<typeof fakeFlowsService> });

    const conv = await repos.conv.save({ id: 'conv-bypass-conn', organizationId: 'org-bypass', flowId: 'flow-bypass', createdByUserId: 'user-bypass', greeted: false, archived: false });
    const consentCallId = seedConsentHistory(repos, conv.id, 'org-bypass');

    const connFixStream = asyncIterable([
      {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          id: 'call-fix-conn',
          name: AssistToolNameENUM.PROPOSE_FLOW_FIX,
          input: { rationale: 'rebind the connector', changes: [{ kind: 'set_field', vertexId: 'v1', fieldName: 'connection', value: 'new-conn-uuid' }] },
        },
      },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const anthropicBypass = { messages: { stream: jest.fn().mockReturnValueOnce(connFixStream) } };
    spyBuildClient(localSvc, anthropicBypass);

    proposeHandlerSpy.mockClear();
    const sinkEvents: Array<{ type: string; [k: string]: unknown }> = [];
    const sink = { events: sinkEvents, emit: (e: { type: string; [k: string]: unknown }) => sinkEvents.push(e), close: jest.fn() };

    await localSvc.sendUserMessage('org-bypass', 'flow-bypass', 'user-bypass', { formSubmission: { callId: consentCallId, values: { __confirmation: true, confirmed: true } as unknown as Record<string, never> } }, sink);

    // Connector rebind → excluded from auto-apply → the normal confirmation gate
    // runs (suspend) and the handler is NOT invoked this turn.
    expect(sinkEvents.find((e) => e.type === 'confirmation-required')).toBeDefined();
    expect(proposeHandlerSpy).not.toHaveBeenCalled();
  });
});

// ─── O4/Task 4 org surface: sendOrgUserMessage (lazy create + conversation-meta + title gen) ─

describe('AssistService — org surface (O4)', () => {
  let repos: ReturnType<typeof fakeRepoFactory>;
  const events: Array<{ name: string; payload: unknown }> = [];
  const eventEmitter = {
    emit: (name: string, payload: unknown) => {
      events.push({ name, payload });
      return true;
    },
  };

  // A flowsService whose every method is a spy so we can assert the org path
  // NEVER touches it (no getById, no updateData/persistWorkingFlow).
  function spyFlowsService() {
    return {
      getById: jest.fn((_orgId: string, flowId: string) => Promise.resolve({ id: flowId, flowVersionId: 'v1', data: { nodes: [], edges: [] }, basedOnTemplateId: null })),
      graphsSavedSince: () => Promise.resolve([]),
      graphOfVersion: () => Promise.resolve(null),
      currentVersion: () => Promise.resolve(null),
      updateData: jest.fn().mockResolvedValue({ flowVersionId: 'v2', triggerSecrets: [] }),
      publish: jest.fn().mockResolvedValue({ publishedVersionId: 'v1', publishedVersionNumber: 1, publishedAt: new Date() }),
    };
  }

  function fakeSink() {
    const sinkEvents: Array<{ type: string; [k: string]: unknown }> = [];
    return {
      events: sinkEvents,
      emit: (e: { type: string; [k: string]: unknown }) => sinkEvents.push(e),
      close: jest.fn(),
    };
  }

  function buildOrgSvc(opts?: { flowsService?: ReturnType<typeof spyFlowsService>; anthropic?: AnthropicLike; undo?: AssistUndoService; orgTitle?: OrgConversationTitleService }): {
    svc: AssistServiceType;
    flowsService: ReturnType<typeof spyFlowsService>;
    undo: AssistUndoService;
    orgTitle: OrgConversationTitleService;
  } {
    const flowsService = opts?.flowsService ?? spyFlowsService();
    const undo = opts?.undo ?? fakeAssistUndoService();
    const orgTitle = opts?.orgTitle ?? fakeOrgTitleService();
    const msg = repos.msg as unknown as {
      save: (row: Partial<MsgRow>) => Promise<unknown>;
      update: (where: { id: string }, partial: Record<string, unknown>) => Promise<unknown>;
      delete: (where: { id: string }) => Promise<unknown>;
    };
    // finalizeAssistantMessage uses update(); the abort path uses delete().
    msg.update = (where, partial) => {
      const row = repos.messages.find((m) => m.id === where.id);
      if (row) Object.assign(row, partial);
      return Promise.resolve({ affected: row ? 1 : 0 });
    };
    msg.delete = (where) => {
      const idx = repos.messages.findIndex((m) => m.id === where.id);
      if (idx >= 0) repos.messages.splice(idx, 1);
      return Promise.resolve({ affected: idx >= 0 ? 1 : 0 });
    };
    const failOpenBudgetGate = {
      reserve: jest.fn().mockResolvedValue({ reservationId: null, warningTriggered: false }),
      release: jest.fn().mockResolvedValue(undefined),
      assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
      // Every turn now reserves regardless of funding source (bryced ruling
      // 2026-08-06) — these generic helper mocks don't exercise the credit
      // gate itself, so a fail-open null-id response keeps them on the same
      // "proceeds normally, falls back to the read-only check" path they took
      // before the hoist.
      reserveCreditsForPlatformCost: jest.fn().mockResolvedValue({ reservationId: null }),
      releaseCredits: jest.fn().mockResolvedValue(undefined),
    } as unknown as BudgetGate;
    const svc = new AssistService(
      repos.conv as unknown as Repository<AssistConversation>,
      repos.conv as unknown as Repository<AssistConversation>,
      repos.msg as unknown as Repository<AssistMessage>,
      repos.msg as unknown as Repository<AssistMessage>,
      eventEmitter as unknown as KFEventEmitterV2,
      new CostCalculatorService(makeCache()),
      new CanvasSummaryService(),
      fakeFlowTemplateContext(),
      new AssistStreamService(),
      flowsService,
      fakeTemplatesService(),
      {} as unknown as SecretRefsServiceP,
      { listManifests: () => [] },
      {} as unknown as ComponentAIMetadataServiceP,
      {} as unknown as ConnectorInstanceServiceP,
      defaultOkUserResolver,
      {} as unknown as ConnectorRegistryServiceP,
      failOpenBudgetGate,
      fakeUserService(AUTHORIZED_ASSIST_PERMS),
      null as unknown as RunsEnqueueService,
      null as unknown as RunsQueryService,
      null as unknown as RunsRerunService,
      null as unknown as RunsCancelService,
      null as unknown as RunInspectorService,
      undo,
      fakeAssistCompaction(),
      nullOrgConfigRead,
      orgTitle,
      fakeUsageRecorder(),
      fakeCreditHeartbeat().asService,
      freeTurnLock,
    );
    if (opts?.anthropic) spyBuildClient(svc, opts.anthropic);
    return { svc, flowsService, undo, orgTitle };
  }

  beforeEach(() => {
    repos = fakeRepoFactory();
    events.length = 0;
  });

  describe('sendOrgUserMessage', () => {
    function textStream() {
      return asyncIterable([
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Here are your flows.' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 20, output_tokens: 6 } },
      ]);
    }

    it('resolves/creates an ORG conversation and never calls flowsService.getById', async () => {
      const anthropic: AnthropicLike = { messages: { stream: jest.fn().mockReturnValueOnce(textStream()) } };
      const { svc, flowsService } = buildOrgSvc({ anthropic });
      const sink = fakeSink();
      await svc.sendOrgUserMessage('org-1', 'user-1', { text: 'list my flows' }, sink);
      expect(flowsService.getById).not.toHaveBeenCalled();
      // The conversation it ran against is an ORG conversation for (org, user).
      const orgConvs = repos.conversations.filter((r) => r.kind === 'ORG' && r.ownerUserId === 'user-1' && !r.archived);
      expect(orgConvs).toHaveLength(1);
      expect(orgConvs[0].flowId).toBeNull();
      // Streamed to completion.
      expect(sink.events.find((e) => e.type === 'text-delta')).toBeTruthy();
      expect(sink.events.at(-1)?.type).toBe('done');
    });

    it.each([
      ['goes on with the right to see flows alone', [PermissionENUM.FLOW_READ], 2],
      ['ends without the right to see flows (svc-1015-09)', [PermissionENUM.FLOW_EXECUTE], 1],
    ])('%s', async (_name, permissions, asked) => {
      async function* usesTool() {
        await Promise.resolve();
        jest.spyOn((svc as unknown as { userService: UserService }).userService, 'computeUserPermissions').mockResolvedValue([{ organizationId: 'org-1', permissions }]);
        yield { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu-1', name: AssistToolNameENUM.LIST_FLOWS, input: {} } };
        yield { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 1, output_tokens: 1 } };
      }
      const streamFn = jest.fn().mockReturnValueOnce(usesTool()).mockReturnValueOnce(textStream());
      const { svc } = buildOrgSvc({ anthropic: { messages: { stream: streamFn } } });
      const sink = fakeSink();
      await svc.sendOrgUserMessage('org-1', 'user-1', { text: 'list my flows' }, sink);
      expect(streamFn).toHaveBeenCalledTimes(asked);
      expect(sink.events.filter((e) => e.type === 'error' && 'code' in e && e.code === 'assist_access_ended')).toHaveLength(2 - asked);
    });

    it("attaches the 'org' tool manifest (org-only tool present, flow-only mutation tool absent)", async () => {
      const streamFn = jest.fn().mockReturnValueOnce(textStream());
      const anthropic: AnthropicLike = { messages: { stream: streamFn } };
      const { svc } = buildOrgSvc({ anthropic });
      const sink = fakeSink();
      await svc.sendOrgUserMessage('org-1', 'user-1', { text: 'what runs failed?' }, sink);
      expect(streamFn).toHaveBeenCalledTimes(1);
      const firstArg = (streamFn.mock.calls[0] as [{ tools: Array<{ name: string }> }])[0];
      const toolNames = firstArg.tools.map((t) => t.name);
      // An org-only tool is present…
      expect(toolNames).toContain(AssistToolNameENUM.LIST_FLOWS);
      // …and a flow-only mutation tool is NOT exposed on the org surface.
      expect(toolNames).not.toContain(AssistToolNameENUM.ADD_NODE);
    });

    it('never calls persistWorkingFlow (flowsService.updateData) and never writes an undo snapshot', async () => {
      const anthropic: AnthropicLike = { messages: { stream: jest.fn().mockReturnValueOnce(textStream()) } };
      const { svc, flowsService, undo } = buildOrgSvc({ anthropic });
      const sink = fakeSink();
      await svc.sendOrgUserMessage('org-1', 'user-1', { text: 'hi' }, sink);
      expect(flowsService.updateData).not.toHaveBeenCalled();
      const captureIfChanged = undo.captureIfChanged as jest.Mock;
      expect(captureIfChanged).not.toHaveBeenCalled();
      // No FLOW_MUTATED event either.
      expect(events.find((e) => e.name === ASSIST_EVENTS.FLOW_MUTATED)).toBeFalsy();
    });

    it('finalizes usage on the org turn (shared cost/finalize core)', async () => {
      const anthropic: AnthropicLike = { messages: { stream: jest.fn().mockReturnValueOnce(textStream()) } };
      const { svc } = buildOrgSvc({ anthropic });
      const sink = fakeSink();
      await svc.sendOrgUserMessage('org-1', 'user-1', { text: 'status?' }, sink);
      const usageEvent = sink.events.find((e) => e.type === 'usage');
      expect(usageEvent).toMatchObject({ type: 'usage', inputTokens: 20, outputTokens: 6 });
    });

    // ─── Task 4: lazy create + conversation-meta + concurrent title generation ──

    it('lazy-create: no conversationId + text creates a row with the fallback title and emits conversation-meta as the FIRST sink frame', async () => {
      const anthropic: AnthropicLike = { messages: { stream: jest.fn().mockReturnValueOnce(textStream()) } };
      const { svc } = buildOrgSvc({ anthropic });
      const sink = fakeSink();
      const longText = 'x'.repeat(80);
      await svc.sendOrgUserMessage('org-1', 'user-1', { text: longText }, sink);

      const orgConvs = repos.conversations.filter((r) => r.kind === 'ORG' && r.ownerUserId === 'user-1' && !r.archived);
      expect(orgConvs).toHaveLength(1);
      // fallbackTitleFromText: >60 chars → first 57 chars + ellipsis.
      expect(orgConvs[0].title).toBe(`${'x'.repeat(57)}…`);

      expect(sink.events[0]).toMatchObject({ type: 'conversation-meta', conversationId: orgConvs[0].id });
      expect(events.find((e) => e.name === ASSIST_EVENTS.CONVERSATION_CREATED)).toBeTruthy();
    });

    it('append: an existing conversationId appends without creating a second row, and conversation-meta still carries that id', async () => {
      const streamFn = jest.fn().mockReturnValueOnce(textStream()).mockReturnValueOnce(textStream());
      const anthropic: AnthropicLike = { messages: { stream: streamFn } };
      const { svc } = buildOrgSvc({ anthropic });

      const sink1 = fakeSink();
      await svc.sendOrgUserMessage('org-1', 'user-1', { text: 'first' }, sink1);
      const conv = repos.conversations.find((r) => r.kind === 'ORG' && r.ownerUserId === 'user-1')!;
      expect(repos.conversations.filter((r) => r.kind === 'ORG')).toHaveLength(1);

      const sink2 = fakeSink();
      await svc.sendOrgUserMessage('org-1', 'user-1', { text: 'second', conversationId: conv.id }, sink2);
      expect(repos.conversations.filter((r) => r.kind === 'ORG')).toHaveLength(1);
      expect(sink2.events[0]).toMatchObject({ type: 'conversation-meta', conversationId: conv.id });
    });

    it('append: a conversationId owned by a different user throws NotFoundException before any sink frames', async () => {
      const { svc } = buildOrgSvc();
      repos.conversations.push({
        id: 'conv-foreign',
        organizationId: 'org-1',
        flowId: null,
        kind: 'ORG',
        ownerUserId: 'user-2',
        createdByUserId: 'user-2',
        greeted: false,
        archived: false,
        title: 'x',
        deletedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      const sink = fakeSink();
      await expect(svc.sendOrgUserMessage('org-1', 'user-1', { text: 'hi', conversationId: 'conv-foreign' }, sink)).rejects.toThrow(NotFoundException);
      expect(sink.events).toHaveLength(0);
    });

    it('append: a soft-deleted conversationId throws NotFoundException before any sink frames', async () => {
      const { svc } = buildOrgSvc();
      repos.conversations.push({
        id: 'conv-deleted',
        organizationId: 'org-1',
        flowId: null,
        kind: 'ORG',
        ownerUserId: 'user-1',
        createdByUserId: 'user-1',
        greeted: false,
        archived: false,
        title: 'x',
        deletedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      const sink = fakeSink();
      await expect(svc.sendOrgUserMessage('org-1', 'user-1', { text: 'hi', conversationId: 'conv-deleted' }, sink)).rejects.toThrow(NotFoundException);
      expect(sink.events).toHaveLength(0);
    });

    it('append: an archived conversationId throws NotFoundException before any sink frames', async () => {
      const { svc } = buildOrgSvc();
      repos.conversations.push({
        id: 'conv-archived',
        organizationId: 'org-1',
        flowId: null,
        kind: 'ORG',
        ownerUserId: 'user-1',
        createdByUserId: 'user-1',
        greeted: false,
        archived: true,
        title: 'x',
        deletedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      const sink = fakeSink();
      await expect(svc.sendOrgUserMessage('org-1', 'user-1', { text: 'hi', conversationId: 'conv-archived' }, sink)).rejects.toThrow(NotFoundException);
      expect(sink.events).toHaveLength(0);
    });

    it('formSubmission without conversationId throws BadRequestException (a resume must carry the conversation id)', async () => {
      const { svc } = buildOrgSvc();
      const sink = fakeSink();
      await expect(svc.sendOrgUserMessage('org-1', 'user-1', { formSubmission: { callId: 'c1', values: { confirmed: true } } }, sink)).rejects.toThrow(BadRequestException);
      expect(sink.events).toHaveLength(0);
      expect(repos.conversations).toHaveLength(0);
    });

    it('a config-resolution failure (resolveOrThrow throws) creates NO orphan conversation row', async () => {
      // Fix round 2 (2026-07-04): resolveOrThrow must run BEFORE the lazy-create
      // path, so a disabled/unconfigured org never accretes an orphan history
      // row (fallback title, no reply) per failed send attempt.
      const { svc } = buildOrgSvc();
      svc.setAssistUserConfigForTest({ resolveForUser: jest.fn().mockResolvedValue({ status: 'DISABLED' }) } as unknown as AssistUserConfigService);
      const sink = fakeSink();
      await expect(svc.sendOrgUserMessage('org-1', 'user-1', { text: 'hi' }, sink)).rejects.toThrow(ForbiddenException);
      expect(sink.events).toHaveLength(0);
      expect(repos.conversations).toHaveLength(0);
    });

    it('starts title generation exactly once for a lazily-created conversation, never for a resumed one', async () => {
      const streamFn = jest.fn().mockReturnValueOnce(textStream()).mockReturnValueOnce(textStream());
      const anthropic: AnthropicLike = { messages: { stream: streamFn } };
      const { svc, orgTitle } = buildOrgSvc({ anthropic });

      const sink1 = fakeSink();
      await svc.sendOrgUserMessage('org-1', 'user-1', { text: 'first' }, sink1);
      const generateAndPersist = orgTitle.generateAndPersist as jest.Mock;
      expect(generateAndPersist).toHaveBeenCalledTimes(1);
      const conv = repos.conversations.find((r) => r.kind === 'ORG' && r.ownerUserId === 'user-1')!;

      const sink2 = fakeSink();
      await svc.sendOrgUserMessage('org-1', 'user-1', { text: 'second', conversationId: conv.id }, sink2);
      expect(generateAndPersist).toHaveBeenCalledTimes(1);
    });
  });
});

// ─── Task 3: org conversation list/get/delete (keyset pagination + soft delete) ─
//
// listOrgConversations builds a raw createQueryBuilder query (Postgres-specific
// composite keyset predicate `(updatedAt, id) < (:cu, :cid)`), so it's tested the
// same way the codebase's other keyset-cursor list queries are (see
// platformRuns.service.spec.ts): assert the exact predicate/order/params sent to
// the builder, and feed getMany() a fixture standing in for what the DB would
// already have filtered+sorted+limited. getOrgConversationById/deleteOrgConversation
// use plain findOne/update, so they reuse the file's in-memory fakeRepoFactory for
// genuine org/owner/kind/archived/deletedAt scoping behavior.

interface ConvQbMock {
  addSelect: jest.Mock;
  where: jest.Mock;
  andWhere: jest.Mock;
  orderBy: jest.Mock;
  addOrderBy: jest.Mock;
  take: jest.Mock;
  getRawAndEntities: jest.Mock;
}

function buildConvQb(rows: ConvRow[]): ConvQbMock {
  return {
    addSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    // listOrgConversations reads the cursor's timestamp from the raw ::text
    // select (updatedAtRaw), not the entity's Date — see
    // AssistService.encodeConversationCursor for why (Date is ms-only).
    getRawAndEntities: jest.fn().mockResolvedValue({
      entities: rows,
      raw: rows.map((r) => ({ updatedAtRaw: r.updatedAt instanceof Date ? r.updatedAt.toISOString() : String(r.updatedAt) })),
    }),
  };
}

function makeConvFixture(overrides: Partial<ConvRow> = {}): ConvRow {
  return {
    id: 'c-1',
    organizationId: 'org-1',
    kind: 'ORG',
    flowId: null,
    ownerUserId: 'user-1',
    createdByUserId: 'user-1',
    greeted: true,
    archived: false,
    title: 'My chat',
    deletedAt: null,
    createdAt: new Date('2026-07-01T00:00:00.000Z'),
    updatedAt: new Date('2026-07-01T00:00:00.000Z'),
    ...overrides,
  };
}

describe('AssistService — org conversation list/get/delete (Task 3)', () => {
  let repos: ReturnType<typeof fakeRepoFactory>;
  const events: Array<{ name: string; payload: unknown }> = [];
  const eventEmitter = {
    emit: (name: string, payload: unknown) => {
      events.push({ name, payload });
      return true;
    },
  };

  function buildSvc(): AssistServiceType {
    return new AssistService(
      repos.conv as unknown as Repository<AssistConversation>, // convRepo (writer) — deleteOrgConversation's findOne/update go through this
      repos.conv as unknown as Repository<AssistConversation>, // convRepoRead — listOrgConversations/getOrgConversationById read through this
      repos.msg as unknown as Repository<AssistMessage>,
      repos.msg as unknown as Repository<AssistMessage>,
      eventEmitter as unknown as KFEventEmitterV2,
      {} as unknown as CostCalculatorService,
      {} as unknown as CanvasSummaryService,
      fakeFlowTemplateContext(),
      {} as unknown as AssistStreamService,
      fakeFlowsService(),
      fakeTemplatesService(),
      {} as unknown as SecretRefsServiceP,
      { listManifests: () => [] },
      {} as unknown as ComponentAIMetadataServiceP,
      {} as unknown as ConnectorInstanceServiceP,
      defaultOkUserResolver,
      {} as unknown as ConnectorRegistryServiceP,
      null as unknown as BudgetGate,
      null as unknown as UserService,
      null as unknown as RunsEnqueueService,
      null as unknown as RunsQueryService,
      null as unknown as RunsRerunService,
      null as unknown as RunsCancelService,
      null as unknown as RunInspectorService,
      fakeAssistUndoService(),
      fakeAssistCompaction(),
      nullOrgConfigRead,
      fakeOrgTitleService(),
      fakeUsageRecorder(),
      fakeCreditHeartbeat().asService,
      freeTurnLock,
    );
  }

  function mockConvQb(rows: ConvRow[]): ConvQbMock {
    const qb = buildConvQb(rows);
    (repos.conv as unknown as { createQueryBuilder: jest.Mock }).createQueryBuilder = jest.fn().mockReturnValue(qb);
    return qb;
  }

  beforeEach(() => {
    repos = fakeRepoFactory();
    events.length = 0;
  });

  describe('listOrgConversations', () => {
    it('scopes the query to org + owner + kind=ORG + archived=false + deletedAt IS NULL, ordered updatedAt DESC, id DESC', async () => {
      const svc = buildSvc();
      const qb = mockConvQb([]);
      await svc.listOrgConversations('org-1', 'user-1');
      expect((repos.conv as unknown as { createQueryBuilder: jest.Mock }).createQueryBuilder).toHaveBeenCalledWith('c');
      // Raw ::text select feeding the cursor with full (µs) precision — see
      // encodeConversationCursor for why a Date-derived cursor would be lossy.
      expect(qb.addSelect).toHaveBeenCalledWith('c."updatedAt"::text', 'updatedAtRaw');
      expect(qb.where).toHaveBeenCalledWith('c."organizationId" = :orgId', { orgId: 'org-1' });
      expect(qb.andWhere).toHaveBeenCalledWith('c."ownerUserId" = :actorUserId', { actorUserId: 'user-1' });
      expect(qb.andWhere).toHaveBeenCalledWith('c.kind = :kind', { kind: 'ORG' });
      expect(qb.andWhere).toHaveBeenCalledWith('c.archived = false');
      expect(qb.andWhere).toHaveBeenCalledWith('c."deletedAt" IS NULL');
      expect(qb.orderBy).toHaveBeenCalledWith('c."updatedAt"', 'DESC');
      expect(qb.addOrderBy).toHaveBeenCalledWith('c.id', 'DESC');
      // Default limit=30 → take(31) (limit+1, to detect a next page).
      expect(qb.take).toHaveBeenCalledWith(31);
    });

    it('maps rows to {id, title, updatedAt} with no extra fields', async () => {
      const svc = buildSvc();
      mockConvQb([makeConvFixture({ id: 'c-1', title: 'My chat', updatedAt: new Date('2026-07-01T10:00:00.000Z') })]);
      const result = await svc.listOrgConversations('org-1', 'user-1');
      expect(result.items).toEqual([{ id: 'c-1', title: 'My chat', updatedAt: '2026-07-01T10:00:00.000Z' }]);
      expect(result.nextCursor).toBeNull();
    });

    it('returns nextCursor + slices to `limit` when more than `limit` rows come back', async () => {
      const svc = buildSvc();
      const rows = [
        makeConvFixture({ id: 'c-3', updatedAt: new Date('2026-07-03T00:00:00.000Z') }),
        makeConvFixture({ id: 'c-2', updatedAt: new Date('2026-07-02T00:00:00.000Z') }),
        makeConvFixture({ id: 'c-1', updatedAt: new Date('2026-07-01T00:00:00.000Z') }),
      ];
      const qb = mockConvQb(rows); // limit=2 → take(3); 3 rows back means there IS a next page
      const result = await svc.listOrgConversations('org-1', 'user-1', undefined, 2);
      expect(qb.take).toHaveBeenCalledWith(3);
      expect(result.items.map((i) => i.id)).toEqual(['c-3', 'c-2']);
      expect(result.nextCursor).not.toBeNull();
    });

    it('returns null nextCursor when rows.length <= limit', async () => {
      const svc = buildSvc();
      const rows = [makeConvFixture({ id: 'c-2', updatedAt: new Date('2026-07-02T00:00:00.000Z') }), makeConvFixture({ id: 'c-1', updatedAt: new Date('2026-07-01T00:00:00.000Z') })];
      mockConvQb(rows);
      const result = await svc.listOrgConversations('org-1', 'user-1', undefined, 2);
      expect(result.items).toHaveLength(2);
      expect(result.nextCursor).toBeNull();
    });

    it('a returned cursor round-trips: the second call applies the keyset predicate with matching params', async () => {
      const svc = buildSvc();
      const rows = [
        makeConvFixture({ id: 'c-3', updatedAt: new Date('2026-07-03T00:00:00.000Z') }),
        makeConvFixture({ id: 'c-2', updatedAt: new Date('2026-07-02T00:00:00.000Z') }),
        makeConvFixture({ id: 'c-1', updatedAt: new Date('2026-07-01T00:00:00.000Z') }),
      ];
      mockConvQb(rows);
      const first = await svc.listOrgConversations('org-1', 'user-1', undefined, 2);
      expect(first.nextCursor).not.toBeNull();

      const secondQb = mockConvQb([]);
      await svc.listOrgConversations('org-1', 'user-1', first.nextCursor!, 2);
      expect(secondQb.andWhere).toHaveBeenCalledWith('(c."updatedAt", c.id) < (:cu::timestamptz, :cid::uuid)', {
        cu: '2026-07-02T00:00:00.000Z',
        cid: 'c-2',
      });
    });

    it('throws BadRequestException for a malformed cursor', async () => {
      const svc = buildSvc();
      mockConvQb([]);
      await expect(svc.listOrgConversations('org-1', 'user-1', 'not-valid-base64url')).rejects.toThrow(BadRequestException);
    });
  });

  describe('getOrgConversationById', () => {
    it('returns the DTO (including title) with its messages, oldest first', async () => {
      const svc = buildSvc();
      repos.conversations.push(makeConvFixture({ id: 'c-1', title: 'My chat' }));
      repos.messages.push(
        { id: 'm-2', conversationId: 'c-1', organizationId: 'org-1', role: AssistMessageRoleENUM.ASSISTANT, blocks: [], createdAt: new Date('2026-07-01T00:01:00.000Z'), inputTokens: null, outputTokens: null, costUsd: null, modelId: null },
        { id: 'm-1', conversationId: 'c-1', organizationId: 'org-1', role: AssistMessageRoleENUM.USER, blocks: [], createdAt: new Date('2026-07-01T00:00:00.000Z'), inputTokens: null, outputTokens: null, costUsd: null, modelId: null },
      );
      const dto = await svc.getOrgConversationById('org-1', 'user-1', 'c-1');
      expect(dto.id).toBe('c-1');
      expect(dto.title).toBe('My chat');
      expect(dto.messages.map((m) => m.id)).toEqual(['m-1', 'm-2']);
    });

    it('throws NotFoundException when the conversation is owned by a different user', async () => {
      const svc = buildSvc();
      repos.conversations.push(makeConvFixture({ id: 'c-1', ownerUserId: 'user-2' }));
      await expect(svc.getOrgConversationById('org-1', 'user-1', 'c-1')).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException when the conversation has been soft-deleted', async () => {
      const svc = buildSvc();
      repos.conversations.push(makeConvFixture({ id: 'c-1', deletedAt: new Date('2026-07-01T00:00:00.000Z') }));
      await expect(svc.getOrgConversationById('org-1', 'user-1', 'c-1')).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException when the conversation is archived', async () => {
      const svc = buildSvc();
      repos.conversations.push(makeConvFixture({ id: 'c-1', archived: true }));
      await expect(svc.getOrgConversationById('org-1', 'user-1', 'c-1')).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException when no conversation with that id exists', async () => {
      const svc = buildSvc();
      await expect(svc.getOrgConversationById('org-1', 'user-1', 'does-not-exist')).rejects.toThrow(NotFoundException);
    });
  });

  describe('deleteOrgConversation', () => {
    it('soft-deletes via update({id, organizationId}, {deletedAt}) and emits CONVERSATION_DELETED', async () => {
      const svc = buildSvc();
      repos.conversations.push(makeConvFixture({ id: 'c-1' }));
      await svc.deleteOrgConversation('org-1', 'user-1', 'c-1');
      const stored = repos.conversations.find((c) => c.id === 'c-1');
      expect(stored?.deletedAt).toBeInstanceOf(Date);
      expect(events.find((e) => e.name === ASSIST_EVENTS.CONVERSATION_DELETED)).toMatchObject({
        name: 'assist.conversation.deleted',
        payload: { conversationId: 'c-1', organizationId: 'org-1', actorUserId: 'user-1' },
      });
    });

    it('throws NotFoundException for a foreign-owner row', async () => {
      const svc = buildSvc();
      repos.conversations.push(makeConvFixture({ id: 'c-1', ownerUserId: 'user-2' }));
      await expect(svc.deleteOrgConversation('org-1', 'user-1', 'c-1')).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException for an already-deleted row', async () => {
      const svc = buildSvc();
      repos.conversations.push(makeConvFixture({ id: 'c-1', deletedAt: new Date('2026-07-01T00:00:00.000Z') }));
      await expect(svc.deleteOrgConversation('org-1', 'user-1', 'c-1')).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException for an archived row, and makes no changes (no update, no event)', async () => {
      const svc = buildSvc();
      repos.conversations.push(makeConvFixture({ id: 'c-1', archived: true }));
      await expect(svc.deleteOrgConversation('org-1', 'user-1', 'c-1')).rejects.toThrow(NotFoundException);
      const stored = repos.conversations.find((c) => c.id === 'c-1');
      expect(stored?.deletedAt).toBeNull();
      expect(events.find((e) => e.name === ASSIST_EVENTS.CONVERSATION_DELETED)).toBeUndefined();
    });

    it('throws NotFoundException for a missing row', async () => {
      const svc = buildSvc();
      await expect(svc.deleteOrgConversation('org-1', 'user-1', 'does-not-exist')).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException on a second delete of the same row', async () => {
      const svc = buildSvc();
      repos.conversations.push(makeConvFixture({ id: 'c-1' }));
      await svc.deleteOrgConversation('org-1', 'user-1', 'c-1');
      await expect(svc.deleteOrgConversation('org-1', 'user-1', 'c-1')).rejects.toThrow(NotFoundException);
    });
  });

  // Fix round 1 (2026-07-04): pre-stream 404/400 validation on POST /messages.
  // assertOrgConversationSendable is the controller's pre-flushHeaders existence
  // check — reads the WRITER repo (same predicate as sendOrgUserMessage's own
  // internal lookup) so a conversation created moments ago can't be a
  // false-404 due to read-replica lag.
  describe('assertOrgConversationSendable', () => {
    it("resolves without throwing for the caller's own, non-deleted, non-archived ORG conversation", async () => {
      const svc = buildSvc();
      repos.conversations.push(makeConvFixture({ id: 'c-1' }));
      await expect(svc.assertOrgConversationSendable('org-1', 'user-1', 'c-1')).resolves.toBeUndefined();
    });

    it('throws NotFoundException for a foreign-owner row', async () => {
      const svc = buildSvc();
      repos.conversations.push(makeConvFixture({ id: 'c-1', ownerUserId: 'user-2' }));
      await expect(svc.assertOrgConversationSendable('org-1', 'user-1', 'c-1')).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException for a soft-deleted row', async () => {
      const svc = buildSvc();
      repos.conversations.push(makeConvFixture({ id: 'c-1', deletedAt: new Date('2026-07-01T00:00:00.000Z') }));
      await expect(svc.assertOrgConversationSendable('org-1', 'user-1', 'c-1')).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException for an archived row', async () => {
      const svc = buildSvc();
      repos.conversations.push(makeConvFixture({ id: 'c-1', archived: true }));
      await expect(svc.assertOrgConversationSendable('org-1', 'user-1', 'c-1')).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException for a missing row', async () => {
      const svc = buildSvc();
      await expect(svc.assertOrgConversationSendable('org-1', 'user-1', 'does-not-exist')).rejects.toThrow(NotFoundException);
    });
  });
});

// ─── SVC-PERF-005: bounded per-turn history load ─────────────────────────────
//
// loadMessagesForTurn is the internal helper sendUserMessage/sendOrgUserMessage
// use to fetch history for AssistCompactionService.maybeCompact — which only
// ever reads messages AT/AFTER conv.summarizedThroughMessageId. Tested
// directly (private-method cast, same technique the file already uses for
// buildClient/resolveOrThrow) since driving a full turn just to observe a
// data-loading helper would be indirect and fragile.

interface SvcWithLoadMessagesForTurn {
  loadMessagesForTurn: (conv: { id: string; summarizedThroughMessageId?: string | null }, orgId: string) => Promise<AssistMessage[]>;
}

describe('AssistService — bounded history load for turns (SVC-PERF-005)', () => {
  function buildSvcWithMsgRepo(msgRepo: { find: jest.Mock; findOne: jest.Mock }): SvcWithLoadMessagesForTurn {
    const nulls = Array.from({ length: 30 }, () => null) as unknown[];
    nulls[2] = msgRepo; // constructor param index 2 = msgRepo, the writer
    return new AssistService(...(nulls as ConstructorParameters<typeof AssistService>)) as unknown as SvcWithLoadMessagesForTurn;
  }

  it('loads the FULL history (no createdAt bound) when the conversation has no summary pointer yet', async () => {
    const find = jest.fn().mockResolvedValue([{ id: 'm1' }, { id: 'm2' }]);
    const findOne = jest.fn();
    const svc = buildSvcWithMsgRepo({ find, findOne });

    const result = await svc.loadMessagesForTurn({ id: 'conv-1', summarizedThroughMessageId: null }, 'org-1');

    expect(findOne).not.toHaveBeenCalled();
    expect(find).toHaveBeenCalledWith({ where: { conversationId: 'conv-1', organizationId: 'org-1' }, order: { createdAt: 'ASC' } });
    expect(result).toEqual([{ id: 'm1' }, { id: 'm2' }]);
  });

  it('bounds the query to createdAt >= the summary-pointer message once one is set', async () => {
    const pointerCreatedAt = new Date('2026-01-01T00:00:00Z');
    const find = jest.fn().mockResolvedValue([]);
    const findOne = jest.fn().mockResolvedValue({ createdAt: pointerCreatedAt });
    const svc = buildSvcWithMsgRepo({ find, findOne });

    await svc.loadMessagesForTurn({ id: 'conv-1', summarizedThroughMessageId: 'm-pointer' }, 'org-1');

    // The pointer's createdAt is looked up by PK first (cheap, indexed).
    expect(findOne).toHaveBeenCalledWith({ where: { id: 'm-pointer', conversationId: 'conv-1', organizationId: 'org-1' }, select: { createdAt: true } });

    // The main query is then bounded by a MoreThanOrEqual(createdAt) operator,
    // not an unbounded conversationId/organizationId-only where clause.
    const findCalls = find.mock.calls as unknown[][];
    const findArgs = findCalls[0][0] as { where: { conversationId: string; organizationId: string; createdAt: FindOperator<Date> } };
    expect(findArgs.where.conversationId).toBe('conv-1');
    expect(findArgs.where.organizationId).toBe('org-1');
    expect(findArgs.where.createdAt).toBeInstanceOf(FindOperator);
    expect(findArgs.where.createdAt.type).toBe('moreThanOrEqual');
    expect(findArgs.where.createdAt.value).toEqual(pointerCreatedAt);
  });

  it("falls back to the full (unbounded) history when the pointer row cannot be found — matches verbatimWindow's own fallback", async () => {
    const find = jest.fn().mockResolvedValue([{ id: 'm1' }]);
    const findOne = jest.fn().mockResolvedValue(undefined); // pointer row vanished
    const svc = buildSvcWithMsgRepo({ find, findOne });

    await svc.loadMessagesForTurn({ id: 'conv-1', summarizedThroughMessageId: 'gone' }, 'org-1');

    expect(find).toHaveBeenCalledTimes(1);
    const findCalls = find.mock.calls as unknown[][];
    const findArgs = findCalls[0][0] as { where: Record<string, unknown> };
    expect(findArgs.where).toEqual({ conversationId: 'conv-1', organizationId: 'org-1' });
  });
});

// ─── SVC-PERF-006: tools-manifest memoized per surface ───────────────────────

interface SvcWithBuildNeutralToolsManifest {
  buildNeutralToolsManifest: (surface: 'flow' | 'org' | 'popover') => unknown[];
}

describe('AssistService — tools manifest memoized per surface (SVC-PERF-006)', () => {
  it('returns the SAME array instance (no rebuild) on a second call for the same surface', () => {
    const svc = newStubSvc() as unknown as SvcWithBuildNeutralToolsManifest;
    const first = svc.buildNeutralToolsManifest('flow');
    const second = svc.buildNeutralToolsManifest('flow');
    expect(second).toBe(first);
  });

  it('builds independent manifests per surface (not sharing one cache slot)', () => {
    const svc = newStubSvc() as unknown as SvcWithBuildNeutralToolsManifest;
    const flowManifest = svc.buildNeutralToolsManifest('flow');
    const orgManifest = svc.buildNeutralToolsManifest('org');
    // Re-fetching 'flow' still returns the cached flow instance, not the org one.
    expect(svc.buildNeutralToolsManifest('flow')).toBe(flowManifest);
    expect(svc.buildNeutralToolsManifest('org')).toBe(orgManifest);
  });
});
