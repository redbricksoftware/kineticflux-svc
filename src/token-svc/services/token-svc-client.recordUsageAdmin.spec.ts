import { ConfigService } from '@nestjs/config';
import { ServiceUnavailableException } from '@nestjs/common';
import nock from 'nock';
import { ProviderSourceENUM } from '@kineticflux/shared-dto/enums/providerSource.enum';
import { TokenSvcClientService, type RecordUsageAdminResponse } from './token-svc-client.service.js';

describe('TokenSvcClientService.recordUsageAdmin', () => {
  const baseUrl = 'http://token-svc.test';
  const adminKey = 'admin-test-key';
  let svc: TokenSvcClientService;

  beforeAll(() => {
    nock.disableNetConnect();
  });
  afterAll(() => {
    nock.enableNetConnect();
    nock.cleanAll();
  });
  beforeEach(() => {
    const config = {
      get: (k: string) => {
        if (k === 'TOKEN_SVC_BASE_URL') return baseUrl;
        if (k === 'TOKEN_SVC_ADMIN_KEY') return adminKey;
        if (k === 'TOKEN_SVC_TIMEOUT_MS') return '10000';
        return undefined;
      },
    } as unknown as ConfigService;
    svc = new TokenSvcClientService(config);
  });
  afterEach(() => nock.cleanAll());

  it('POSTs to /v1/admin/usage with X-Admin-Key header and body containing orgId', async () => {
    const scope = nock(baseUrl)
      .post('/v1/admin/usage', (body: Record<string, unknown>) => body.orgId === 'org-1' && body.inputTokens === '100')
      .matchHeader('x-admin-key', adminKey)
      .reply(201, { id: 'evt-1', replayed: false, costCents: '250', costUsd: '$2.50' });

    const result = await svc.recordUsageAdmin({
      orgId: 'org-1',
      name: 'flow-run:v',
      occurredAt: '2026-05-21T00:00:00.000Z',
      llm: 'anthropic',
      model: 'claude-sonnet-4-6',
      inputTokens: '100',
      outputTokens: '200',
    });
    expect(result.id).toBe('evt-1');
    expect(result.replayed).toBe(false);
    expect(result.costCents).toBe('250');
    expect(result.costUsd).toBe('$2.50');
    expect(scope.isDone()).toBe(true);
  });

  // Every provider that the runner reports for llm, embedding, speech-to-text and text-to-speech,
  // with the name under which token-svc looks for its models. (token-svc-014-01)
  it.each([
    ['anthropic', 'anthropic'],
    ['openai', 'openai'],
    ['ollama', 'ollama'],
    ['cohere', 'cohere'],
    ['deepgram', 'deepgram'],
    ['elevenlabs', 'elevenlabs'],
    ['gemini', 'google'],
    ['vertex-ai', 'google'],
    // Not in the catalog, so their usage is still refused.
    ['mistral', 'mistral'],
    ['azure-openai', 'azure-openai'],
    ['aws-bedrock', 'aws-bedrock'],
    ['perplexity', 'perplexity'],
    ['groq', 'groq'],
    ['openrouter', 'openrouter'],
  ])('names the vendor of %s as the catalog does: %s', async (llm, expected) => {
    let sent: Record<string, unknown> = {};
    nock(baseUrl)
      .post('/v1/admin/usage', (body: Record<string, unknown>) => {
        sent = body;
        return true;
      })
      .reply(201, { id: 'evt-1', replayed: false, costCents: '0', costUsd: '$0.00' });
    await svc.recordUsageAdmin({ orgId: 'org-1', name: 'flow-run:v', occurredAt: '2026-05-21T00:00:00.000Z', llm, model: 'm', inputTokens: '1', outputTokens: '2' });
    expect(sent).toMatchObject({ llm: expected, model: 'm', inputTokens: '1' });
  });

  it('forwards optional cacheWriteTokens and cacheReadTokens in the body', async () => {
    const scope = nock(baseUrl)
      .post('/v1/admin/usage', (body: Record<string, unknown>) => body.cacheWriteTokens === '50' && body.cacheReadTokens === '75')
      .matchHeader('x-admin-key', adminKey)
      .reply(201, { id: 'evt-2', replayed: false, costCents: '300', costUsd: '$3.00' });

    const result = await svc.recordUsageAdmin({
      orgId: 'org-2',
      name: 'flow-run:v',
      occurredAt: '2026-05-21T00:00:00.000Z',
      llm: 'anthropic',
      model: 'claude-sonnet-4-6',
      inputTokens: '100',
      outputTokens: '200',
      cacheWriteTokens: '50',
      cacheReadTokens: '75',
    });
    expect(result.id).toBe('evt-2');
    expect(scope.isDone()).toBe(true);
  });

  it('rethrows on token-svc 5xx for retry-cron to handle', async () => {
    nock(baseUrl).post('/v1/admin/usage').reply(503, { message: 'down' });
    await expect(
      svc.recordUsageAdmin({
        orgId: 'org-1',
        name: 'x',
        occurredAt: '2026-05-21T00:00:00.000Z',
        llm: 'a',
        model: 'b',
        inputTokens: '1',
        outputTokens: '1',
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  // R1: the billing decision only takes effect if it survives serialization. The
  // service-level spec proves the job CHOOSES PLATFORM; this proves the client
  // puts it on the wire rather than dropping an unknown field.
  it('forwards providerSource=PLATFORM in the serialized body', async () => {
    const scope = nock(baseUrl)
      .post('/v1/admin/usage', (body: Record<string, unknown>) => body.providerSource === 'PLATFORM')
      .matchHeader('x-admin-key', adminKey)
      .reply(201, { id: 'evt-platform', replayed: false, costCents: '5', costUsd: '$0.05' });

    const result = await svc.recordUsageAdmin({
      orgId: 'org-4',
      name: 'auto_diagnosis',
      occurredAt: '2026-07-26T00:00:00.000Z',
      llm: 'anthropic',
      model: 'claude-sonnet-4-6',
      inputTokens: '100',
      outputTokens: '50',
      providerSource: ProviderSourceENUM.PLATFORM,
    });
    expect(result.id).toBe('evt-platform');
    expect(scope.isDone()).toBe(true);
  });

  it('includes idempotencyKey and metadata when provided', async () => {
    const scope = nock(baseUrl)
      .post('/v1/admin/usage', (body: { idempotencyKey?: string; metadata?: { flowRunId?: string } }) => body.idempotencyKey === 'idem-123' && body.metadata?.flowRunId === 'run-abc')
      .matchHeader('x-admin-key', adminKey)
      .reply(201, { id: 'evt-3', replayed: true, costCents: '100', costUsd: '$1.00' });

    const result = await svc.recordUsageAdmin({
      orgId: 'org-3',
      name: 'flow-run:v',
      occurredAt: '2026-05-21T00:00:00.000Z',
      llm: 'anthropic',
      model: 'claude-haiku-4-5',
      inputTokens: '50',
      outputTokens: '50',
      idempotencyKey: 'idem-123',
      metadata: { flowRunId: 'run-abc' },
    });
    expect(result.replayed).toBe(true);
    expect(scope.isDone()).toBe(true);
  });

  /**
   * The credit-hold verdict, added by token-svc `4b3e49f` (its roulette
   * 2026-08-12-usageservice-1-1). Until then the usage POST consumed the hold
   * named on its body but reported nothing about what it found, so the only way
   * to see TOK-BUG-012's `expired` was a SECOND `/credit/consume` round-trip
   * that briefly double-counted the hold against the charge.
   *
   * Pinning the PARSE matters more than pinning the field: a verdict svc
   * mis-reads is worse than one it never had. `expired` means the reaper freed
   * this hold's capacity — it may already belong to another reservation, so the
   * charge that just landed can be over-cap — while every other value is
   * routine. Inventing either direction misreports the org's ledger.
   */
  describe('creditHoldStatus', () => {
    function recordWithVerdict(reply: Record<string, unknown>) {
      nock(baseUrl)
        .post('/v1/admin/usage')
        .matchHeader('x-admin-key', adminKey)
        .reply(201, { id: 'evt-hold', replayed: false, costCents: '10', costUsd: '$0.10', ...reply });

      return svc.recordUsageAdmin({
        orgId: 'org-1',
        name: 'assist_turn',
        occurredAt: '2026-05-21T00:00:00.000Z',
        llm: 'anthropic',
        model: 'claude-sonnet-4-6',
        inputTokens: '100',
        outputTokens: '200',
        creditReservationId: '22222222-2222-4222-8222-222222222222',
      });
    }

    it.each(['consumed', 'expired', 'noop'] as const)('parses the %s verdict off the usage response', async (status) => {
      await expect(recordWithVerdict({ creditHoldStatus: status })).resolves.toMatchObject({ creditHoldStatus: status });
    });

    /**
     * The compat arm, and the reason the client normalizes instead of trusting
     * the wire: against a token-svc older than `4b3e49f` the key is simply not
     * there. Absent must mean "no verdict" — identical to the behaviour svc had
     * before this field existed — and must NEVER be read as a verdict, least of
     * all as `expired`.
     */
    it('reports null when the field is ABSENT — a pre-4b3e49f token-svc degrades to "no verdict"', async () => {
      await expect(recordWithVerdict({})).resolves.toMatchObject({ creditHoldStatus: null });
    });

    // Both HTTP surfaces serialize the service's `undefined` as `?? null`, which
    // is what a caller sees when no hold was named, on an idempotent replay, or
    // when metering is off.
    it('reports null on an explicit null (no hold named, idempotent replay, or metering off)', async () => {
      await expect(recordWithVerdict({ creditHoldStatus: null })).resolves.toMatchObject({ creditHoldStatus: null });
    });

    /**
     * Negative control on the normalizer. `blockedBy` on the reserve response is
     * already documented here as an OPEN string set that token-svc may grow, and
     * this union is no different — but the declared type is a CLOSED three-value
     * union, so an unrecognized status must not be smuggled through it. Null is
     * the honest answer: it is by definition not a verdict svc knows how to act
     * on. Without this case the two tests above pass on a client that simply
     * assigns the raw field through.
     */
    it('reports null for an unrecognized status rather than leaking it into the declared union', async () => {
      await expect(recordWithVerdict({ creditHoldStatus: 'reaped' })).resolves.toMatchObject({ creditHoldStatus: null });
    });

    /**
     * A body that is not an object at all. The only thing acting on this value
     * is a metering write, which must degrade rather than fail — a throw on the
     * property read would be caught upstream and reported as a lost charge for
     * a charge that actually landed. `recordUsageAdmin` used to discard the body
     * entirely for that caller, so reading a field out of it must not introduce
     * a way to break on garbage.
     */
    it('reports null without throwing when the body is not an object', async () => {
      await expect(recordWithVerdict({})).resolves.toBeDefined();

      nock(baseUrl).post('/v1/admin/usage').reply(201, 'null', { 'content-type': 'application/json' });
      const result = await svc.recordUsageAdmin({
        orgId: 'org-1',
        name: 'assist_turn',
        occurredAt: '2026-05-21T00:00:00.000Z',
        llm: 'anthropic',
        model: 'claude-sonnet-4-6',
        inputTokens: '100',
        outputTokens: '200',
      });
      expect(result.creditHoldStatus).toBeNull();
    });

    it('leaves the rest of the response untouched while normalizing the verdict', async () => {
      await expect(recordWithVerdict({ creditHoldStatus: 'expired' })).resolves.toEqual({
        id: 'evt-hold',
        replayed: false,
        costCents: '10',
        costUsd: '$0.10',
        creditHoldStatus: 'expired',
      });
    });
  });

  /**
   * The metering-disabled short-circuit. `UsageService.record` returns
   * `{ event: null, skipped: true }` when `METERING_ENABLED === 'false'`, and
   * `AdminUsageController` serializes that as an EXPLICIT `id: null` — not an
   * absent key, and not a 4xx. It is the only response shape with no usage event
   * behind it, so it is the only one where `id` is not an id.
   *
   * Every consumer already treats a falsy id as "nothing to reference"
   * (`runEventsConsumer` leaves `usageEventId` null, both retry paths skip their
   * backfill, `replayRejection` resolves the record with a null id). What was
   * wrong was the DECLARED type: `id: string` promised something the wire does
   * not, which is why the LLM replay arm never hedged where its connector twin
   * did.
   */
  describe('metering-disabled response', () => {
    // Compile-time half of the guard: the declared type must ADMIT the shape
    // token-svc actually sends. This literal does not type-check against an
    // `id: string`, so narrowing the field back is a typecheck failure rather
    // than a runtime surprise months later.
    const METERING_OFF_WIRE = { id: null, replayed: false, costCents: '0', costUsd: '$0.00', creditHoldStatus: null } satisfies RecordUsageAdminResponse;

    it('passes an explicit id:null through rather than coercing it to a string', async () => {
      // `skipped: true` rides along undeclared: `id === null` already carries the
      // same information for every svc caller, and the connector twin declares
      // `skipped` only because ITS id is absent rather than null.
      const scope = nock(baseUrl)
        .post('/v1/admin/usage')
        .matchHeader('x-admin-key', adminKey)
        .reply(201, { ...METERING_OFF_WIRE, skipped: true });

      const result = await svc.recordUsageAdmin({
        orgId: 'org-1',
        name: 'flow-run:v',
        occurredAt: '2026-05-21T00:00:00.000Z',
        llm: 'anthropic',
        model: 'claude-sonnet-4-6',
        inputTokens: '100',
        outputTokens: '200',
      });

      expect(result.id).toBeNull();
      expect(result.replayed).toBe(false);
      expect(result.costCents).toBe('0');
      expect(result.creditHoldStatus).toBeNull();
      expect(scope.isDone()).toBe(true);
    });
  });
});
