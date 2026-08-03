import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { ProServiceQuote, Flow, FlowVersion, Organization, QuoteStatusENUM, User } from '@kineticflux/shared-dto';
import { ProServiceQuoteService } from './pro-service-quote.service.js';
import { ActiveRequestError } from '../errors.js';
import { EstimateService } from './estimate.service.js';
import { QuoteTextService } from './quote-text.service.js';
import { ProServiceQuoteSettingsService } from './pro-service-quote-settings.service.js';
import { WebhookService } from './webhook.service.js';
import { encryptSecret } from '../utils/encrypt-secret.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';

const repoMock = () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  save: jest.fn((row: Record<string, unknown>) => Promise.resolve({ ...row, id: 'q1' })),
  create: jest.fn((row: Record<string, unknown>) => row),
  update: jest.fn(),
  count: jest.fn().mockResolvedValue(0),
});

describe('ProServiceQuoteService.submit', () => {
  let svc: ProServiceQuoteService;
  let flowRepo: ReturnType<typeof repoMock>;
  let quoteRepo: ReturnType<typeof repoMock>;
  let versionRepo: ReturnType<typeof repoMock>;
  let events: { emit: jest.Mock };
  // EntityManager mock for the transactional save
  let txEm: { create: jest.Mock; save: jest.Mock; createQueryBuilder: jest.Mock };
  let txQb: { update: jest.Mock; set: jest.Mock; where: jest.Mock; execute: jest.Mock };

  beforeEach(async () => {
    // Ensure PRO_SERVICE_WEBHOOK_KEY is set so onApplicationBootstrap doesn't throw
    process.env.PRO_SERVICE_WEBHOOK_KEY = 'test-key-32chars-padding-padding1';

    flowRepo = repoMock();
    quoteRepo = repoMock();
    versionRepo = repoMock();
    events = { emit: jest.fn() };

    // Build a minimal EntityManager that the transaction callback receives
    txQb = { update: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), execute: jest.fn().mockResolvedValue({}) };
    txEm = {
      create: jest.fn((_, row: Record<string, unknown>) => row),
      save: jest.fn((_cls: unknown, row: Record<string, unknown>) => Promise.resolve({ ...row, id: 'q1' })),
      createQueryBuilder: jest.fn().mockReturnValue(txQb),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        ProServiceQuoteService,
        { provide: getRepositoryToken(ProServiceQuote), useValue: quoteRepo },
        { provide: getRepositoryToken(ProServiceQuote, 'read'), useValue: quoteRepo },
        { provide: getRepositoryToken(Flow), useValue: flowRepo },
        { provide: getRepositoryToken(Flow, 'read'), useValue: flowRepo },
        { provide: getRepositoryToken(FlowVersion, 'read'), useValue: versionRepo },
        { provide: getRepositoryToken(Organization, 'read'), useValue: repoMock() },
        { provide: getRepositoryToken(User, 'read'), useValue: repoMock() },
        {
          provide: getDataSourceToken(),
          useValue: {
            transaction: jest.fn((cb: (em: typeof txEm) => Promise<unknown>) => cb(txEm)),
          },
        },
        { provide: EstimateService, useValue: { aggregateMinutes: jest.fn().mockReturnValue({ low: 10, high: 20, breakdown: [] }), computeCost: jest.fn().mockReturnValue('5.00') } },
        { provide: QuoteTextService, useValue: { generate: jest.fn().mockResolvedValue({ headlineSummary: 'h', narrative: 'n', conversationSummary: null }) } },
        {
          provide: ProServiceQuoteSettingsService,
          useValue: {
            readSingleton: jest.fn().mockResolvedValue({ webhookUrl: null, webhookSecretEncrypted: null }),
            readOrgConfig: jest.fn().mockResolvedValue(null),
            readMinutesMap: jest.fn().mockResolvedValue(new Map()),
            resolveRateBand: jest.fn().mockReturnValue({ low: '10.00', high: '20.00' }),
          },
        },
        { provide: WebhookService, useValue: { deliver: jest.fn().mockResolvedValue({ ok: true }) } },
        { provide: KFEventEmitterV2, useValue: events },
      ],
    }).compile();
    svc = moduleRef.get(ProServiceQuoteService);
  });

  afterEach(() => {
    delete process.env.PRO_SERVICE_WEBHOOK_KEY;
  });

  it('throws ActiveRequestError when flow.proServiceQuoteActive is true', async () => {
    flowRepo.findOne.mockResolvedValue({ flowId: 'f1', organizationId: 'o1', proServiceQuoteActive: true, name: 'Flow' });
    await expect(
      svc.submit({
        organizationId: 'o1',
        flowId: 'f1',
        requesterUserId: 'u1',
        body: { minutesLow: 10, minutesHigh: 20, headlineSummary: 'h', narrative: 'n' },
      }),
    ).rejects.toBeInstanceOf(ActiveRequestError);
  });

  it('throws NotFoundException when flow is not found', async () => {
    flowRepo.findOne.mockResolvedValue(null);
    await expect(
      svc.submit({
        organizationId: 'o1',
        flowId: 'f1',
        requesterUserId: 'u1',
        body: { minutesLow: 10, minutesHigh: 20, headlineSummary: 'h', narrative: 'n' },
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('persists inside a transaction, updates flow flag inside same txn, and emits submitted event', async () => {
    flowRepo.findOne.mockResolvedValue({ flowId: 'f1', organizationId: 'o1', proServiceQuoteActive: false, name: 'Flow' });
    const result = await svc.submit({
      organizationId: 'o1',
      flowId: 'f1',
      requesterUserId: 'u1',
      body: { minutesLow: 10, minutesHigh: 20, headlineSummary: 'h', narrative: 'n' },
    });
    expect(result.id).toBe('q1');
    // Verify the quote was saved inside the transaction (txEm.save, not quoteRepo.save)
    expect(txEm.save).toHaveBeenCalled();
    // Verify proServiceQuoteActive flag was set inside the same txn
    expect(txQb.execute).toHaveBeenCalled();
    expect(events.emit).toHaveBeenCalledWith('pro_service_quote.submitted', expect.objectContaining({ organizationId: 'o1', actorUserId: 'u1' }));
  });

  it('uses KFEventEmitterV2, not raw EventEmitter2', async () => {
    flowRepo.findOne.mockResolvedValue({ flowId: 'f1', organizationId: 'o1', proServiceQuoteActive: false, name: 'Flow' });
    await svc.submit({
      organizationId: 'o1',
      flowId: 'f1',
      requesterUserId: 'u1',
      body: { minutesLow: 10, minutesHigh: 20, headlineSummary: 'h', narrative: 'n' },
    });
    expect(events.emit).toHaveBeenCalledWith('pro_service_quote.submitted', expect.any(Object));
  });
});

// ─── ASMISC-7: webhook delivery failures are observable ─────────────────────
describe('ProServiceQuoteService.submit — webhook failure observability (ASMISC-7)', () => {
  let svc: ProServiceQuoteService;
  let flowRepo: ReturnType<typeof repoMock>;
  let events: { emit: jest.Mock };
  let deliver: jest.Mock;
  // Valid 32-byte hex key so decryptSecret can run against a real encrypted blob.
  const HEX_KEY = 'a'.repeat(64);

  async function build(): Promise<void> {
    process.env.PRO_SERVICE_WEBHOOK_KEY = HEX_KEY;
    flowRepo = repoMock();
    events = { emit: jest.fn() };
    deliver = jest.fn();
    const txQb = { update: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), execute: jest.fn().mockResolvedValue({}) };
    const txEm = {
      create: jest.fn((_: unknown, row: Record<string, unknown>) => row),
      save: jest.fn((_cls: unknown, row: Record<string, unknown>) => Promise.resolve({ ...row, id: 'q1' })),
      createQueryBuilder: jest.fn().mockReturnValue(txQb),
    };
    const encryptedSecret = encryptSecret('hook-secret', HEX_KEY);
    const moduleRef = await Test.createTestingModule({
      providers: [
        ProServiceQuoteService,
        { provide: getRepositoryToken(ProServiceQuote), useValue: repoMock() },
        { provide: getRepositoryToken(ProServiceQuote, 'read'), useValue: repoMock() },
        { provide: getRepositoryToken(Flow), useValue: flowRepo },
        { provide: getRepositoryToken(Flow, 'read'), useValue: flowRepo },
        { provide: getRepositoryToken(FlowVersion, 'read'), useValue: repoMock() },
        { provide: getRepositoryToken(Organization, 'read'), useValue: { ...repoMock(), findOne: jest.fn().mockResolvedValue({ name: 'Org' }) } },
        { provide: getRepositoryToken(User, 'read'), useValue: { ...repoMock(), findOne: jest.fn().mockResolvedValue({ emailOrUserName: 'u@e.com' }) } },
        { provide: getDataSourceToken(), useValue: { transaction: jest.fn((cb: (em: typeof txEm) => Promise<unknown>) => cb(txEm)) } },
        { provide: EstimateService, useValue: { aggregateMinutes: jest.fn().mockReturnValue({ low: 10, high: 20, breakdown: [] }), computeCost: jest.fn().mockReturnValue('5.00') } },
        { provide: QuoteTextService, useValue: { generate: jest.fn().mockResolvedValue({ headlineSummary: 'h', narrative: 'n', conversationSummary: null }) } },
        {
          provide: ProServiceQuoteSettingsService,
          useValue: {
            // Webhook ENABLED: url + encrypted secret present so deliver() runs.
            readSingleton: jest.fn().mockResolvedValue({ webhookUrl: 'https://hook.example.com', webhookSecretEncrypted: encryptedSecret }),
            readOrgConfig: jest.fn().mockResolvedValue(null),
            readMinutesMap: jest.fn().mockResolvedValue(new Map()),
            resolveRateBand: jest.fn().mockReturnValue({ low: '10.00', high: '20.00' }),
          },
        },
        { provide: WebhookService, useValue: { deliver } },
        { provide: KFEventEmitterV2, useValue: events },
      ],
    }).compile();
    svc = moduleRef.get(ProServiceQuoteService);
    flowRepo.findOne.mockResolvedValue({ flowId: 'f1', organizationId: 'o1', proServiceQuoteActive: false, name: 'Flow' });
  }

  afterEach(() => {
    delete process.env.PRO_SERVICE_WEBHOOK_KEY;
  });

  const submitArgs = { organizationId: 'o1', flowId: 'f1', requesterUserId: 'u1', body: { minutesLow: 10, minutesHigh: 20, headlineSummary: 'h', narrative: 'n' } };

  it('emits pro_service_quote.webhook_failed and still returns the quote when deliver returns { ok: false }', async () => {
    await build();
    deliver.mockResolvedValue({ ok: false, statusCode: 500, detail: 'upstream 500' });

    const result = await svc.submit(submitArgs);

    expect(result.id).toBe('q1'); // submit still succeeds
    expect(deliver).toHaveBeenCalledTimes(1);
    const reasonContains500: unknown = expect.stringContaining('500');
    expect(events.emit).toHaveBeenCalledWith('pro_service_quote.webhook_failed', expect.objectContaining({ organizationId: 'o1', quoteId: 'q1', reason: reasonContains500 }));
  });

  it('emits pro_service_quote.webhook_failed and still returns the quote when deliver throws', async () => {
    await build();
    deliver.mockRejectedValue(new Error('ECONNREFUSED'));

    const result = await svc.submit(submitArgs);

    expect(result.id).toBe('q1');
    const reasonContainsEconnrefused: unknown = expect.stringContaining('ECONNREFUSED');
    expect(events.emit).toHaveBeenCalledWith('pro_service_quote.webhook_failed', expect.objectContaining({ quoteId: 'q1', reason: reasonContainsEconnrefused }));
  });

  it('does NOT emit webhook_failed on a successful delivery', async () => {
    await build();
    deliver.mockResolvedValue({ ok: true, statusCode: 200 });

    await svc.submit(submitArgs);

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(events.emit).not.toHaveBeenCalledWith('pro_service_quote.webhook_failed', expect.anything());
  });
});

// ─── svc-30-F1 / SVC-BUG-034: org-scoped, transactional flow flag updates ────
// Both patchOrg (org-surface close) and patchAdmin (admin close) must include
// organizationId in the flow-flag UPDATE criteria so every tenant-scoped
// UPDATE carries the convention-mandated org predicate (svc-30-F1) — AND
// (SVC-BUG-034) the quote save and the flag clear must commit in the SAME
// transaction, so the update now runs through the transactional EntityManager
// (em.update), not the standalone flowWriteRepo.
describe('ProServiceQuoteService — flow flag update includes organizationId and is transactional (svc-30-F1 / SVC-BUG-034)', () => {
  const ORG_ID = 'org-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const FLOW_ID = 'flow-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const QUOTE_ID = 'q-cccccccc-cccc-cccc-cccc-cccccccccccc';
  const ACTOR_ID = 'user-dddddddd-dddd-dddd-dddd-dddddddddddd';

  function buildOpenQuote(): ProServiceQuote {
    return {
      id: QUOTE_ID,
      organizationId: ORG_ID,
      flowId: FLOW_ID,
      status: QuoteStatusENUM.OPEN,
      requesterUserId: ACTOR_ID,
      closedAt: null,
      closedByUserId: null,
    } as unknown as ProServiceQuote;
  }

  type TxEm = { create: jest.Mock; save: jest.Mock; update: jest.Mock; createQueryBuilder: jest.Mock };

  async function buildSvc(writeRepo: ReturnType<typeof repoMock>, flowWriteRepo: ReturnType<typeof repoMock>): Promise<{ svc: ProServiceQuoteService; txEm: TxEm }> {
    process.env.PRO_SERVICE_WEBHOOK_KEY = 'a'.repeat(64);
    const txEm: TxEm = {
      create: jest.fn((_: unknown, row: Record<string, unknown>) => row),
      // Echoes back whatever entity was passed in — patchOrg/patchAdmin mutate
      // `quote` in place before calling save(), so the echoed row already
      // carries the right post-mutation fields (status, closedAt, etc.).
      save: jest.fn((_cls: unknown, row: Record<string, unknown>) => Promise.resolve({ ...row, id: QUOTE_ID })),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      createQueryBuilder: jest.fn().mockReturnValue({ update: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), execute: jest.fn().mockResolvedValue({}) }),
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        ProServiceQuoteService,
        { provide: getRepositoryToken(ProServiceQuote), useValue: writeRepo },
        { provide: getRepositoryToken(ProServiceQuote, 'read'), useValue: writeRepo },
        { provide: getRepositoryToken(Flow), useValue: flowWriteRepo },
        { provide: getRepositoryToken(Flow, 'read'), useValue: flowWriteRepo },
        { provide: getRepositoryToken(FlowVersion, 'read'), useValue: repoMock() },
        { provide: getRepositoryToken(Organization, 'read'), useValue: repoMock() },
        { provide: getRepositoryToken(User, 'read'), useValue: repoMock() },
        { provide: getDataSourceToken(), useValue: { transaction: jest.fn((cb: (em: typeof txEm) => Promise<unknown>) => cb(txEm)) } },
        { provide: EstimateService, useValue: { aggregateMinutes: jest.fn().mockReturnValue({ low: 10, high: 20, breakdown: [] }), computeCost: jest.fn().mockReturnValue('5.00') } },
        { provide: QuoteTextService, useValue: { generate: jest.fn().mockResolvedValue({ headlineSummary: 'h', narrative: 'n', conversationSummary: null }) } },
        {
          provide: ProServiceQuoteSettingsService,
          useValue: {
            readSingleton: jest.fn().mockResolvedValue({ webhookUrl: null, webhookSecretEncrypted: null }),
            readOrgConfig: jest.fn().mockResolvedValue(null),
            readMinutesMap: jest.fn().mockResolvedValue(new Map()),
            resolveRateBand: jest.fn().mockReturnValue({ low: '10.00', high: '20.00' }),
          },
        },
        { provide: WebhookService, useValue: { deliver: jest.fn().mockResolvedValue({ ok: true }) } },
        { provide: KFEventEmitterV2, useValue: { emit: jest.fn() } },
      ],
    }).compile();
    return { svc: moduleRef.get(ProServiceQuoteService), txEm };
  }

  afterEach(() => {
    delete process.env.PRO_SERVICE_WEBHOOK_KEY;
  });

  it('patchOrg close: quote save + flow-flag clear run inside ONE transaction, with organizationId in the criteria', async () => {
    const writeRepo = repoMock();
    const flowWriteRepo = repoMock();
    const quote = buildOpenQuote();
    writeRepo.findOne.mockResolvedValue(quote);

    const { svc: svc2, txEm } = await buildSvc(writeRepo, flowWriteRepo);
    // patchOrg signature: { quoteId, organizationId, actorUserId, actorIsRequester, isAdmin, body }
    await (svc2 as unknown as { patchOrg: (args: Record<string, unknown>) => Promise<unknown> }).patchOrg({
      quoteId: QUOTE_ID,
      organizationId: ORG_ID,
      actorUserId: ACTOR_ID,
      actorIsRequester: true,
      isAdmin: false,
      body: { status: QuoteStatusENUM.CLOSED },
    });

    // SVC-BUG-034: the flag clear must go through the SAME transactional EntityManager
    // as the quote save, not a standalone repo call outside the transaction.
    expect(txEm.save).toHaveBeenCalled();
    // The update criteria MUST include organizationId so the tenant-scoped UPDATE
    // convention is honoured (svc-30-F1 regression guard).
    expect(txEm.update).toHaveBeenCalledWith(Flow, expect.objectContaining({ flowId: FLOW_ID, organizationId: ORG_ID }), expect.objectContaining({ proServiceQuoteActive: false }));
    // The old non-transactional call must be gone entirely.
    expect(flowWriteRepo.update).not.toHaveBeenCalled();
  });

  it('patchAdmin close: quote save + flow-flag clear run inside ONE transaction, with organizationId in the criteria', async () => {
    const writeRepo = repoMock() as ReturnType<typeof repoMock> & { createQueryBuilder: jest.Mock };
    const flowWriteRepo = repoMock();
    const quote = buildOpenQuote();
    // patchAdmin uses createQueryBuilder, so mock that for the quote lookup
    const qb = { comment: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), getOne: jest.fn().mockResolvedValue(quote) };
    (writeRepo as unknown as { createQueryBuilder: jest.Mock }).createQueryBuilder = jest.fn().mockReturnValue(qb);

    const { svc: svc2, txEm } = await buildSvc(writeRepo, flowWriteRepo);
    await (svc2 as unknown as { patchAdmin: (args: Record<string, unknown>) => Promise<unknown> }).patchAdmin({ quoteId: QUOTE_ID, actorUserId: ACTOR_ID, body: { status: QuoteStatusENUM.CLOSED } });

    expect(txEm.save).toHaveBeenCalled();
    expect(txEm.update).toHaveBeenCalledWith(Flow, expect.objectContaining({ flowId: FLOW_ID, organizationId: ORG_ID }), expect.objectContaining({ proServiceQuoteActive: false }));
    expect(flowWriteRepo.update).not.toHaveBeenCalled();
  });
});

// ─── svc-29-F1: authorization-critical patchOrg / getOwn / list / patchAdmin ─
describe('ProServiceQuoteService — patchOrg / getOwn / list / patchAdmin (svc-29-F1)', () => {
  const ORG = 'org-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const FLOW = 'flow-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const QUOTE = 'q-cccccccc-cccc-cccc-cccc-cccccccccccc';
  const ACTOR = 'user-dddddddd-dddd-dddd-dddd-dddddddddddd';
  const OTHER = 'user-eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';

  function openQuote(overrides: Partial<ProServiceQuote> = {}): ProServiceQuote {
    return { id: QUOTE, organizationId: ORG, flowId: FLOW, status: QuoteStatusENUM.OPEN, requesterUserId: ACTOR, closedAt: null, closedByUserId: null, ...overrides } as unknown as ProServiceQuote;
  }

  async function buildSvcWithQuote(
    quote: ProServiceQuote | null,
  ): Promise<{ svc: ProServiceQuoteService; writeRepo: ReturnType<typeof repoMock>; readRepo: ReturnType<typeof repoMock>; flowWriteRepo: ReturnType<typeof repoMock>; events: { emit: jest.Mock }; txEm: { save: jest.Mock; update: jest.Mock } }> {
    process.env.PRO_SERVICE_WEBHOOK_KEY = 'a'.repeat(64);
    const writeRepo = repoMock();
    const readRepo = repoMock();
    const flowWriteRepo = repoMock();
    const events = { emit: jest.fn() };
    // patchAdmin uses createQueryBuilder; writeRepo mock needs it
    const qb = { comment: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), getOne: jest.fn().mockResolvedValue(quote) };
    (writeRepo as unknown as Record<string, unknown>).createQueryBuilder = jest.fn().mockReturnValue(qb);
    writeRepo.findOne.mockResolvedValue(quote);
    readRepo.findOne.mockResolvedValue(quote);
    readRepo.find.mockResolvedValue(quote ? [quote] : []);
    // SVC-BUG-034: patchOrg/patchAdmin now save + (on close) clear the flow flag
    // through the SAME transactional EntityManager — txEm.save echoes back the
    // already-mutated `quote` object (status/closedAt/etc are set on it before
    // save() is called), so it needs no separate CLOSED-shape mock like the old
    // writeRepo.save.mockResolvedValue(...) did.
    const txEm = {
      create: jest.fn((_: unknown, row: Record<string, unknown>) => row),
      save: jest.fn((_cls: unknown, row: Record<string, unknown>) => Promise.resolve({ ...row, id: QUOTE })),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      createQueryBuilder: jest.fn().mockReturnValue({ update: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), execute: jest.fn().mockResolvedValue({}) }),
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        ProServiceQuoteService,
        { provide: getRepositoryToken(ProServiceQuote), useValue: writeRepo },
        { provide: getRepositoryToken(ProServiceQuote, 'read'), useValue: readRepo },
        { provide: getRepositoryToken(Flow), useValue: flowWriteRepo },
        { provide: getRepositoryToken(Flow, 'read'), useValue: repoMock() },
        { provide: getRepositoryToken(FlowVersion, 'read'), useValue: repoMock() },
        { provide: getRepositoryToken(Organization, 'read'), useValue: repoMock() },
        { provide: getRepositoryToken(User, 'read'), useValue: repoMock() },
        { provide: getDataSourceToken(), useValue: { transaction: jest.fn((cb: (em: typeof txEm) => Promise<unknown>) => cb(txEm)) } },
        { provide: EstimateService, useValue: { aggregateMinutes: jest.fn().mockReturnValue({ low: 10, high: 20, breakdown: [] }), computeCost: jest.fn().mockReturnValue('5.00') } },
        { provide: QuoteTextService, useValue: { generate: jest.fn().mockResolvedValue({ headlineSummary: 'h', narrative: 'n', conversationSummary: null }) } },
        {
          provide: ProServiceQuoteSettingsService,
          useValue: {
            readSingleton: jest.fn().mockResolvedValue({ webhookUrl: null, webhookSecretEncrypted: null }),
            readOrgConfig: jest.fn().mockResolvedValue(null),
            readMinutesMap: jest.fn().mockResolvedValue(new Map()),
            resolveRateBand: jest.fn().mockReturnValue({ low: '10.00', high: '20.00' }),
          },
        },
        { provide: WebhookService, useValue: { deliver: jest.fn().mockResolvedValue({ ok: true }) } },
        { provide: KFEventEmitterV2, useValue: events },
      ],
    }).compile();
    return { svc: moduleRef.get(ProServiceQuoteService), writeRepo, readRepo, flowWriteRepo, events, txEm };
  }

  afterEach(() => {
    delete process.env.PRO_SERVICE_WEBHOOK_KEY;
  });

  // ── patchOrg ──────────────────────────────────────────────────────────────

  it('patchOrg: org-scoped — not-found quote throws NotFoundException', async () => {
    const { svc } = await buildSvcWithQuote(null);
    await expect((svc as unknown as { patchOrg: (a: Record<string, unknown>) => Promise<unknown> }).patchOrg({ quoteId: QUOTE, organizationId: ORG, actorUserId: ACTOR, actorIsRequester: true, isAdmin: false, body: {} })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('patchOrg: only_close_allowed_on_org_surface — non-CLOSED status throws BadRequestException', async () => {
    const { svc } = await buildSvcWithQuote(openQuote());
    await expect(
      (svc as unknown as { patchOrg: (a: Record<string, unknown>) => Promise<unknown> }).patchOrg({ quoteId: QUOTE, organizationId: ORG, actorUserId: ACTOR, actorIsRequester: true, isAdmin: false, body: { status: QuoteStatusENUM.IN_PROGRESS } }),
    ).rejects.toMatchObject({ response: expect.objectContaining({ message: 'only_close_allowed_on_org_surface' }) as Record<string, unknown> });
  });

  it('patchOrg: cannot_close — non-requester cannot close OPEN quote (ForbiddenException)', async () => {
    const { svc } = await buildSvcWithQuote(openQuote());
    await expect(
      (svc as unknown as { patchOrg: (a: Record<string, unknown>) => Promise<unknown> }).patchOrg({ quoteId: QUOTE, organizationId: ORG, actorUserId: OTHER, actorIsRequester: false, isAdmin: false, body: { status: QuoteStatusENUM.CLOSED } }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('patchOrg: cannot_close — requester cannot close a non-OPEN quote (ForbiddenException)', async () => {
    const { svc } = await buildSvcWithQuote(openQuote({ status: QuoteStatusENUM.IN_PROGRESS }));
    await expect(
      (svc as unknown as { patchOrg: (a: Record<string, unknown>) => Promise<unknown> }).patchOrg({ quoteId: QUOTE, organizationId: ORG, actorUserId: ACTOR, actorIsRequester: true, isAdmin: false, body: { status: QuoteStatusENUM.CLOSED } }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('patchOrg: requester can close OPEN quote — emits pro_service_quote.closed', async () => {
    const { svc, events } = await buildSvcWithQuote(openQuote());
    await (svc as unknown as { patchOrg: (a: Record<string, unknown>) => Promise<unknown> }).patchOrg({ quoteId: QUOTE, organizationId: ORG, actorUserId: ACTOR, actorIsRequester: true, isAdmin: false, body: { status: QuoteStatusENUM.CLOSED } });
    expect(events.emit).toHaveBeenCalledWith('pro_service_quote.closed', expect.objectContaining({ organizationId: ORG, actorUserId: ACTOR, quoteId: QUOTE }));
  });

  // ── getOwn / list org-scoping ─────────────────────────────────────────────

  it('getOwn: returns NotFoundException for quote belonging to wrong org (org-scoped via readRepo)', async () => {
    const { svc, readRepo } = await buildSvcWithQuote(null);
    // readRepo already mocks findOne to return null for wrong org
    readRepo.findOne.mockResolvedValue(null);
    await expect((svc as unknown as { getOwn: (a: Record<string, unknown>) => Promise<unknown> }).getOwn({ organizationId: 'other-org', quoteId: QUOTE })).rejects.toBeInstanceOf(NotFoundException);
    // The findOne call MUST include organizationId (org-scoping invariant)
    expect(readRepo.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId: 'other-org' }) as Record<string, unknown> }));
  });

  it('list: passes organizationId to readRepo.find (org-scoping in every query)', async () => {
    const { svc, readRepo } = await buildSvcWithQuote(openQuote());
    await (svc as unknown as { list: (a: Record<string, unknown>) => Promise<unknown> }).list({ organizationId: ORG, limit: 10 });
    expect(readRepo.find).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId: ORG }) as Record<string, unknown> }));
  });

  // ── patchAdmin transition ─────────────────────────────────────────────────

  it('patchAdmin: OPEN→IN_PROGRESS transition emits pro_service_quote.in_progress', async () => {
    // No flow-flag clear on an IN_PROGRESS transition (only CLOSED touches
    // it), so txEm.save's echo-back of the mutated `quote` (status set to
    // IN_PROGRESS by the service) is all that's needed here.
    const { svc, events, txEm } = await buildSvcWithQuote(openQuote());
    await (svc as unknown as { patchAdmin: (a: Record<string, unknown>) => Promise<unknown> }).patchAdmin({ quoteId: QUOTE, actorUserId: ACTOR, body: { status: QuoteStatusENUM.IN_PROGRESS } });
    expect(events.emit).toHaveBeenCalledWith('pro_service_quote.in_progress', expect.objectContaining({ organizationId: ORG, actorUserId: ACTOR }));
    expect(txEm.update).not.toHaveBeenCalled();
  });

  it('patchOrg / patchAdmin close: quote save + flow-flag clear commit inside ONE transaction (SVC-BUG-034)', async () => {
    const { svc, txEm } = await buildSvcWithQuote(openQuote());
    await (svc as unknown as { patchOrg: (a: Record<string, unknown>) => Promise<unknown> }).patchOrg({ quoteId: QUOTE, organizationId: ORG, actorUserId: ACTOR, actorIsRequester: true, isAdmin: false, body: { status: QuoteStatusENUM.CLOSED } });

    expect(txEm.save).toHaveBeenCalled();
    expect(txEm.update).toHaveBeenCalledWith(Flow, expect.objectContaining({ flowId: FLOW, organizationId: ORG }), expect.objectContaining({ proServiceQuoteActive: false }));
  });
});

// ── loadFlowNodes org-predicate (tenant-iso) ─────────────────────────────────
// The private loadFlowNodes helper must include organizationId in the where
// clause of its versionReadRepo.findOne call, otherwise it performs a cross-org
// read that trips MissingOrgFilterGuard in dev/CI and violates tenant isolation.
describe('ProServiceQuoteService.loadFlowNodes — includes organizationId in findOne (loadFlowNodes-org-predicate)', () => {
  const ORG_ID = 'org-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const FLOW_ID = 'flow-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const VERSION_ID = 'ver-cccccccc-cccc-cccc-cccc-cccccccccccc';

  async function buildSvcWithVersion(versionRepo: ReturnType<typeof repoMock>) {
    process.env.PRO_SERVICE_WEBHOOK_KEY = 'a'.repeat(64);
    const flowRepo = repoMock();
    const txEm = {
      create: jest.fn((_: unknown, row: Record<string, unknown>) => row),
      save: jest.fn((_cls: unknown, row: Record<string, unknown>) => Promise.resolve({ ...row, id: 'q1' })),
      createQueryBuilder: jest.fn().mockReturnValue({ update: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), execute: jest.fn().mockResolvedValue({}) }),
    };
    // Flow with a publishedVersionId so loadFlowNodes proceeds to the findOne
    flowRepo.findOne.mockResolvedValue({
      flowId: FLOW_ID,
      organizationId: ORG_ID,
      proServiceQuoteActive: false,
      name: 'Test Flow',
      publishedVersionId: VERSION_ID,
      draftVersionId: null,
    });
    const moduleRef = await Test.createTestingModule({
      providers: [
        ProServiceQuoteService,
        { provide: getRepositoryToken(ProServiceQuote), useValue: repoMock() },
        { provide: getRepositoryToken(ProServiceQuote, 'read'), useValue: repoMock() },
        { provide: getRepositoryToken(Flow), useValue: flowRepo },
        { provide: getRepositoryToken(Flow, 'read'), useValue: flowRepo },
        { provide: getRepositoryToken(FlowVersion, 'read'), useValue: versionRepo },
        { provide: getRepositoryToken(Organization, 'read'), useValue: repoMock() },
        { provide: getRepositoryToken(User, 'read'), useValue: repoMock() },
        { provide: getDataSourceToken(), useValue: { transaction: jest.fn((cb: (em: typeof txEm) => Promise<unknown>) => cb(txEm)) } },
        {
          provide: EstimateService,
          useValue: { aggregateMinutes: jest.fn().mockReturnValue({ low: 10, high: 20, breakdown: [] }), computeCost: jest.fn().mockReturnValue('5.00') },
        },
        { provide: QuoteTextService, useValue: { generate: jest.fn().mockResolvedValue({ headlineSummary: 'h', narrative: 'n', conversationSummary: null }) } },
        {
          provide: ProServiceQuoteSettingsService,
          useValue: {
            readSingleton: jest.fn().mockResolvedValue({ webhookUrl: null, webhookSecretEncrypted: null }),
            readOrgConfig: jest.fn().mockResolvedValue(null),
            readMinutesMap: jest.fn().mockResolvedValue(new Map()),
            resolveRateBand: jest.fn().mockReturnValue({ low: '10.00', high: '20.00' }),
          },
        },
        { provide: WebhookService, useValue: { deliver: jest.fn().mockResolvedValue({ ok: true }) } },
        { provide: KFEventEmitterV2, useValue: { emit: jest.fn() } },
      ],
    }).compile();
    return moduleRef.get(ProServiceQuoteService);
  }

  afterEach(() => {
    delete process.env.PRO_SERVICE_WEBHOOK_KEY;
  });

  it('versionReadRepo.findOne is called with organizationId in the where clause (loadFlowNodes-org-predicate)', async () => {
    const versionRepo = repoMock();
    // Return a minimal FlowVersion so the preview path completes
    versionRepo.findOne.mockResolvedValue({ flowVersionId: VERSION_ID, data: { nodes: [], edges: [] } });

    const svc = await buildSvcWithVersion(versionRepo);
    await (svc as unknown as { preview: (a: Record<string, unknown>) => Promise<unknown> }).preview({ organizationId: ORG_ID, flowId: FLOW_ID });

    // The findOne on FlowVersion MUST include organizationId to satisfy org-scoping
    expect(versionRepo.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ organizationId: ORG_ID }) as Record<string, unknown>,
      }),
    );
  });
});

/**
 * DTO-SEC-038/SVC-SEC-243: `adminNotes` is internal admin-only commentary
 * ("NOT returned to the requesting org") that the single shared `toRead()`
 * mapper was disclosing to the requesting org via every org-facing read
 * route. `toOrgRead()` must omit it while `toRead()` (admin-facing) keeps it.
 *
 * `toRead`/`toOrgRead` touch no injected dependency, so the service is built
 * via `Object.create` rather than a full `Test.createTestingModule` — this
 * pins the mapper CONTRACT directly instead of exercising unrelated DI wiring.
 */
describe('ProServiceQuoteService.toRead / toOrgRead (DTO-SEC-038/SVC-SEC-243)', () => {
  function buildSvc(): ProServiceQuoteService {
    return Object.create(ProServiceQuoteService.prototype) as ProServiceQuoteService;
  }

  function buildQuote(): ProServiceQuote {
    return {
      id: 'quote-1',
      organizationId: 'org-1',
      flowId: 'flow-1',
      requesterUserId: 'user-1',
      status: QuoteStatusENUM.OPEN,
      assignedAdminUserId: null,
      estimatedMinutesLow: 60,
      estimatedMinutesHigh: 120,
      rateLowPerHour: '100.00',
      rateHighPerHour: '150.00',
      headlineSummary: 'headline',
      narrative: 'narrative',
      conversationSummary: null,
      orgNotes: 'visible to the requesting org',
      adminNotes: 'internal — upsell opportunity, NOT for the org',
      submittedAt: new Date('2026-07-01T00:00:00.000Z'),
      inProgressAt: null,
      closedAt: null,
      closedByUserId: null,
      closeReason: null,
      createdAt: new Date('2026-07-01T00:00:00.000Z'),
      updatedAt: new Date('2026-07-01T00:00:00.000Z'),
    } as unknown as ProServiceQuote;
  }

  it('toRead (admin-facing) includes adminNotes', () => {
    const out = buildSvc().toRead(buildQuote(), null, null, null);
    expect(out.adminNotes).toBe('internal — upsell opportunity, NOT for the org');
  });

  it('toOrgRead (org-facing) omits adminNotes entirely — not present as a key, not nulled', () => {
    const out = buildSvc().toOrgRead(buildQuote(), null, null, null);
    expect(out).not.toHaveProperty('adminNotes');
  });

  it('toOrgRead still returns the org-visible orgNotes and other fields unchanged', () => {
    const out = buildSvc().toOrgRead(buildQuote(), 'Acme Corp', 'My Flow', 'requester@example.com');
    expect(out).toMatchObject({
      id: 'quote-1',
      organizationName: 'Acme Corp',
      flowName: 'My Flow',
      requesterEmail: 'requester@example.com',
      orgNotes: 'visible to the requesting org',
    });
  });
});
