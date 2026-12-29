import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { LessThan, QueryFailedError } from 'typeorm';
import { ProServiceQuote, Flow, FlowVersion, Organization, QuoteStatusENUM, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { ProServiceQuoteService } from './pro-service-quote.service.js';
import { ActiveRequestError, ConcurrentModificationError } from '../errors.js';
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

    // Build a minimal EntityManager that the transaction callback receives.
    // proservicequ-1-1: execute() resolves { affected: 1 } — submit() now reads
    // the affected-row count of its conditional flag claim and treats anything
    // other than exactly 1 as "another submit won the race".
    txQb = { update: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), execute: jest.fn().mockResolvedValue({ affected: 1 }) };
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
        { provide: getRepositoryToken(RoleMembership, 'read'), useValue: repoMock() },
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
    const txQb = { update: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), execute: jest.fn().mockResolvedValue({ affected: 1 }) };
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
        { provide: getRepositoryToken(RoleMembership, 'read'), useValue: repoMock() },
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

  // psq-4: a TRANSPORT error (deliver()'s catch → { ok:false, detail } with NO
  // statusCode) used to emit reason='status_none' with the real cause reaching
  // only logger.warn — defeating ASMISC-7's "observable ON THE EVENT" goal.
  it('carries the transport-error detail on the emitted event, not just status_none (psq-4)', async () => {
    await build();
    deliver.mockResolvedValue({ ok: false, detail: 'getaddrinfo ENOTFOUND hook.example.com' });

    await svc.submit(submitArgs);

    const detailContainsCause: unknown = expect.stringContaining('ENOTFOUND');
    expect(events.emit).toHaveBeenCalledWith('pro_service_quote.webhook_failed', expect.objectContaining({ reason: 'status_none', detail: detailContainsCause }));
  });
});

/** What patchOrg and patchAdmin use of the EntityManager: a change of columns, and the row as it is then. */
function quoteWrites(loaded: () => unknown) {
  const changes: Record<string, unknown> = {};
  return {
    update: jest.fn((entity: unknown, _key: unknown, columns: Record<string, unknown>) => {
      if (entity === ProServiceQuote) Object.assign(changes, columns);
      return Promise.resolve({ affected: 1 });
    }),
    findOneByOrFail: jest.fn(async () => ({ ...((await loaded()) as object), ...changes })),
  };
}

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

  type TxEm = { create: jest.Mock; save: jest.Mock; createQueryBuilder: jest.Mock } & ReturnType<typeof quoteWrites>;

  async function buildSvc(writeRepo: ReturnType<typeof repoMock>, flowWriteRepo: ReturnType<typeof repoMock>): Promise<{ svc: ProServiceQuoteService; txEm: TxEm }> {
    process.env.PRO_SERVICE_WEBHOOK_KEY = 'a'.repeat(64);
    const txEm: TxEm = {
      create: jest.fn((_: unknown, row: Record<string, unknown>) => row),
      // Echoes back whatever entity was passed in — patchOrg/patchAdmin mutate
      // `quote` in place before calling save(), so the echoed row already
      // carries the right post-mutation fields (status, closedAt, etc.).
      save: jest.fn((_cls: unknown, row: Record<string, unknown>) => Promise.resolve({ ...row, id: QUOTE_ID })),
      ...quoteWrites(() => writeRepo.findOne() as unknown),
      createQueryBuilder: jest.fn().mockReturnValue({ update: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), execute: jest.fn().mockResolvedValue({ affected: 1 }) }),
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
        { provide: getRepositoryToken(RoleMembership, 'read'), useValue: repoMock() },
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
      body: { status: QuoteStatusENUM.CLOSED },
    });

    // SVC-BUG-034: the flag clear must go through the SAME transactional EntityManager
    // as the quote save, not a standalone repo call outside the transaction.
    expect(txEm.update).toHaveBeenCalledWith(ProServiceQuote, expect.anything(), expect.objectContaining({ status: QuoteStatusENUM.CLOSED }));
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
    writeRepo.findOne.mockResolvedValue(quote);

    const { svc: svc2, txEm } = await buildSvc(writeRepo, flowWriteRepo);
    await (svc2 as unknown as { patchAdmin: (args: Record<string, unknown>) => Promise<unknown> }).patchAdmin({ quoteId: QUOTE_ID, actorUserId: ACTOR_ID, body: { status: QuoteStatusENUM.CLOSED } });

    expect(txEm.update).toHaveBeenCalledWith(ProServiceQuote, expect.anything(), expect.objectContaining({ status: QuoteStatusENUM.CLOSED }));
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
      ...quoteWrites(() => quote),
      createQueryBuilder: jest.fn().mockReturnValue({ update: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), execute: jest.fn().mockResolvedValue({ affected: 1 }) }),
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
        { provide: getRepositoryToken(RoleMembership, 'read'), useValue: repoMock() },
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
    await expect((svc as unknown as { patchOrg: (a: Record<string, unknown>) => Promise<unknown> }).patchOrg({ quoteId: QUOTE, organizationId: ORG, actorUserId: ACTOR, actorIsRequester: true, body: {} })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('patchOrg: only_close_allowed_on_org_surface — non-CLOSED status throws BadRequestException', async () => {
    const { svc } = await buildSvcWithQuote(openQuote());
    await expect(
      (svc as unknown as { patchOrg: (a: Record<string, unknown>) => Promise<unknown> }).patchOrg({ quoteId: QUOTE, organizationId: ORG, actorUserId: ACTOR, actorIsRequester: true, body: { status: QuoteStatusENUM.IN_PROGRESS } }),
    ).rejects.toMatchObject({ response: expect.objectContaining({ message: 'only_close_allowed_on_org_surface' }) as Record<string, unknown> });
  });

  it('patchOrg: cannot_close — non-requester cannot close OPEN quote (ForbiddenException)', async () => {
    const { svc } = await buildSvcWithQuote(openQuote());
    await expect(
      (svc as unknown as { patchOrg: (a: Record<string, unknown>) => Promise<unknown> }).patchOrg({ quoteId: QUOTE, organizationId: ORG, actorUserId: OTHER, actorIsRequester: false, body: { status: QuoteStatusENUM.CLOSED } }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('patchOrg: cannot_close — requester cannot close a non-OPEN quote (ForbiddenException)', async () => {
    const { svc } = await buildSvcWithQuote(openQuote({ status: QuoteStatusENUM.IN_PROGRESS }));
    await expect(
      (svc as unknown as { patchOrg: (a: Record<string, unknown>) => Promise<unknown> }).patchOrg({ quoteId: QUOTE, organizationId: ORG, actorUserId: ACTOR, actorIsRequester: true, body: { status: QuoteStatusENUM.CLOSED } }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('patchOrg: requester can close OPEN quote — emits pro_service_quote.closed', async () => {
    const { svc, events } = await buildSvcWithQuote(openQuote());
    await (svc as unknown as { patchOrg: (a: Record<string, unknown>) => Promise<unknown> }).patchOrg({ quoteId: QUOTE, organizationId: ORG, actorUserId: ACTOR, actorIsRequester: true, body: { status: QuoteStatusENUM.CLOSED } });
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
    expect(txEm.update).not.toHaveBeenCalledWith(Flow, expect.anything(), expect.anything());
  });

  it('patchOrg / patchAdmin close: quote save + flow-flag clear commit inside ONE transaction (SVC-BUG-034)', async () => {
    const { svc, txEm } = await buildSvcWithQuote(openQuote());
    await (svc as unknown as { patchOrg: (a: Record<string, unknown>) => Promise<unknown> }).patchOrg({ quoteId: QUOTE, organizationId: ORG, actorUserId: ACTOR, actorIsRequester: true, body: { status: QuoteStatusENUM.CLOSED } });

    expect(txEm.update).toHaveBeenCalledWith(ProServiceQuote, expect.anything(), expect.objectContaining({ status: QuoteStatusENUM.CLOSED }));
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
      createQueryBuilder: jest.fn().mockReturnValue({ update: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), execute: jest.fn().mockResolvedValue({ affected: 1 }) }),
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
        { provide: getRepositoryToken(RoleMembership, 'read'), useValue: repoMock() },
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
    const out = buildSvc().toRead(buildQuote());
    expect(out.adminNotes).toBe('internal — upsell opportunity, NOT for the org');
  });

  it('toOrgRead (org-facing) omits adminNotes entirely — not present as a key, not nulled', () => {
    const out = buildSvc().toOrgRead(buildQuote());
    expect(out).not.toHaveProperty('adminNotes');
  });

  // psq-3: the dead organizationName/flowName/requesterEmail enrichment params
  // were dropped (every call site passed nulls); the DTO fields remain but are
  // emitted as null until a future pass wires the lookups. The org-visible
  // orgNotes and the rest of the projection are unchanged.
  it('toOrgRead still returns the org-visible orgNotes; the not-yet-wired enrichment fields are null (psq-3)', () => {
    const out = buildSvc().toOrgRead(buildQuote());
    expect(out).toMatchObject({
      id: 'quote-1',
      organizationName: null,
      flowName: null,
      requesterEmail: null,
      orgNotes: 'visible to the requesting org',
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// roulette 2026-08-11-proservicequ findings 1-1 / 1-3 / 1-5 / 1-6 / 1-7
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Shared harness for the finding-fix suites below. Deliberately does NOT
 * provide `getRepositoryToken(Flow)` (the default/writer Flow repo) —
 * proservicequ-1-5 removed that injection, and its absence here is the
 * regression guard: reintroducing the ctor param makes every one of these
 * suites fail to compile the testing module with a Nest resolution error.
 */
interface HarnessOverrides {
  flowRow?: Record<string, unknown> | null;
  versionRow?: Record<string, unknown> | null;
  quoteRow?: Record<string, unknown> | null;
  claimAffected?: number;
  saveImpl?: jest.Mock;
  estimate?: { aggregateMinutes: jest.Mock; computeCost: jest.Mock } | 'real';
  minutesMap?: Map<string, { low: number; high: number }>;
  rateBand?: { low: string | null; high: string | null };
  settingsRow?: Record<string, unknown>;
  quoteText?: { headlineSummary: string; narrative: string; conversationSummary: string | null };
  listRows?: Record<string, unknown>[];
  listAllRows?: Record<string, unknown>[];
  /** psq-5: the platform-admin membership the assignee lookup resolves to. */
  membershipRow?: Record<string, unknown> | null;
}

interface Harness {
  svc: ProServiceQuoteService;
  readRepo: ReturnType<typeof repoMock> & { createQueryBuilder: jest.Mock };
  writeRepo: ReturnType<typeof repoMock> & { createQueryBuilder: jest.Mock };
  flowReadRepo: ReturnType<typeof repoMock>;
  versionReadRepo: ReturnType<typeof repoMock>;
  roleMembershipReadRepo: ReturnType<typeof repoMock>;
  events: { emit: jest.Mock<boolean, [string, unknown]> };
  settings: { readSingleton: jest.Mock; readOrgConfig: jest.Mock; readMinutesMap: jest.Mock; resolveRateBand: jest.Mock };
  estimate: { aggregateMinutes: jest.Mock; computeCost: jest.Mock } | EstimateService;
  quoteTextGenerate: jest.Mock;
  txQb: { update: jest.Mock; set: jest.Mock; where: jest.Mock; execute: jest.Mock };
  txEm: { create: jest.Mock; save: jest.Mock; createQueryBuilder: jest.Mock } & ReturnType<typeof quoteWrites>;
  readQb: { comment: jest.Mock; where: jest.Mock; andWhere: jest.Mock; orderBy: jest.Mock; take: jest.Mock; getMany: jest.Mock; getOne: jest.Mock };
  /** Chronological log of the transactional writes, for ordering assertions. */
  txCallLog: string[];
}

const VALID_HEX_KEY = 'a'.repeat(64);

async function buildHarness(o: HarnessOverrides = {}): Promise<Harness> {
  process.env.PRO_SERVICE_WEBHOOK_KEY = VALID_HEX_KEY;

  const txCallLog: string[] = [];
  const readRepo = repoMock() as ReturnType<typeof repoMock> & { createQueryBuilder: jest.Mock };
  const writeRepo = repoMock() as ReturnType<typeof repoMock> & { createQueryBuilder: jest.Mock };
  const flowReadRepo = repoMock();
  const versionReadRepo = repoMock();
  const roleMembershipReadRepo = repoMock();
  const events = { emit: jest.fn<boolean, [string, unknown]>() };

  flowReadRepo.findOne.mockResolvedValue(o.flowRow === undefined ? { flowId: 'f1', organizationId: 'o1', proServiceQuoteActive: false, name: 'Flow' } : o.flowRow);
  versionReadRepo.findOne.mockResolvedValue(o.versionRow ?? null);
  // psq-5: assignee membership lookup — default null (no membership → not admin).
  roleMembershipReadRepo.findOne.mockResolvedValue(o.membershipRow ?? null);
  readRepo.find.mockResolvedValue(o.listRows ?? []);
  readRepo.findOne.mockResolvedValue(o.quoteRow ?? null);
  // patchOrg loads through the WRITER (it is about to save the row).
  writeRepo.findOne.mockResolvedValue(o.quoteRow ?? null);

  // One QB object serves both readRepo (listAll/getAny) and writeRepo (patchAdmin).
  const readQb = {
    comment: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue(o.listAllRows ?? []),
    getOne: jest.fn().mockResolvedValue(o.quoteRow ?? null),
  };
  readRepo.createQueryBuilder = jest.fn().mockReturnValue(readQb);
  writeRepo.createQueryBuilder = jest.fn().mockReturnValue(readQb);

  const txQb = {
    update: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    execute: jest.fn(() => {
      txCallLog.push('claim');
      return Promise.resolve({ affected: o.claimAffected ?? 1 });
    }),
  };
  const save =
    o.saveImpl ??
    jest.fn((_cls: unknown, row: Record<string, unknown>) => {
      txCallLog.push('save');
      return Promise.resolve({ ...row, id: 'q1' });
    });
  const txEm = {
    create: jest.fn((_: unknown, row: Record<string, unknown>) => row),
    save,
    ...quoteWrites(() => o.quoteRow),
    createQueryBuilder: jest.fn().mockReturnValue(txQb),
  };

  const estimate = o.estimate === 'real' ? new EstimateService() : (o.estimate ?? { aggregateMinutes: jest.fn().mockReturnValue({ low: 10, high: 20, breakdown: [] }), computeCost: jest.fn().mockReturnValue('5.00') });
  const quoteTextGenerate = jest.fn().mockResolvedValue(o.quoteText ?? { headlineSummary: 'h', narrative: 'n', conversationSummary: null });
  const settings = {
    readSingleton: jest.fn().mockResolvedValue(o.settingsRow ?? { webhookUrl: null, webhookSecretEncrypted: null }),
    readOrgConfig: jest.fn().mockResolvedValue(null),
    readMinutesMap: jest.fn().mockResolvedValue(o.minutesMap ?? new Map()),
    resolveRateBand: jest.fn().mockReturnValue(o.rateBand ?? { low: '10.00', high: '20.00' }),
  };

  const moduleRef = await Test.createTestingModule({
    providers: [
      ProServiceQuoteService,
      { provide: getRepositoryToken(ProServiceQuote), useValue: writeRepo },
      { provide: getRepositoryToken(ProServiceQuote, 'read'), useValue: readRepo },
      // NOTE: no `getRepositoryToken(Flow)` — see the doc comment above.
      { provide: getRepositoryToken(Flow, 'read'), useValue: flowReadRepo },
      { provide: getRepositoryToken(FlowVersion, 'read'), useValue: versionReadRepo },
      { provide: getRepositoryToken(Organization, 'read'), useValue: repoMock() },
      { provide: getRepositoryToken(User, 'read'), useValue: repoMock() },
      { provide: getRepositoryToken(RoleMembership, 'read'), useValue: roleMembershipReadRepo },
      { provide: getDataSourceToken(), useValue: { transaction: jest.fn((cb: (em: typeof txEm) => Promise<unknown>) => cb(txEm)) } },
      { provide: EstimateService, useValue: estimate },
      { provide: QuoteTextService, useValue: { generate: quoteTextGenerate } },
      { provide: ProServiceQuoteSettingsService, useValue: settings },
      { provide: WebhookService, useValue: { deliver: jest.fn().mockResolvedValue({ ok: true }) } },
      { provide: KFEventEmitterV2, useValue: events },
    ],
  }).compile();

  return { svc: moduleRef.get(ProServiceQuoteService), readRepo, writeRepo, flowReadRepo, versionReadRepo, roleMembershipReadRepo, events, settings, estimate, quoteTextGenerate, txQb, txEm, readQb, txCallLog };
}

const SUBMIT_BODY = { minutesLow: 10, minutesHigh: 20, headlineSummary: 'h', narrative: 'n' };
const submitArgs = (body: Record<string, unknown> = SUBMIT_BODY) => ({ organizationId: 'o1', flowId: 'f1', requesterUserId: 'u1', body: body as never });

afterEach(() => {
  delete process.env.PRO_SERVICE_WEBHOOK_KEY;
});

// ─── proservicequ-1-1: the one-active-quote gate is a conditional UPDATE ─────
/**
 * The pre-check reads `flow.proServiceQuoteActive` from the READ REPLICA,
 * outside the write transaction, and the transaction then inserted the quote
 * and set the flag unconditionally — so two concurrent submits both passed the
 * gate and both created an OPEN quote. Closing one cleared the shared flag
 * while the other stayed OPEN.
 *
 * The authority is now a compare-and-set UPDATE inside the transaction:
 * `SET proServiceQuoteActive = true WHERE flowId = :id AND organizationId =
 * :org AND proServiceQuoteActive = false`, with affected-rows === 1 required.
 */
describe('ProServiceQuoteService.submit — one-active-quote gate is transactional (proservicequ-1-1)', () => {
  it('claims the flag with a CONDITIONAL update: the predicate requires proServiceQuoteActive = false', async () => {
    const h = await buildHarness();
    await h.svc.submit(submitArgs());

    expect(h.txQb.update).toHaveBeenCalledWith(Flow);
    expect(h.txQb.set).toHaveBeenCalledWith({ proServiceQuoteActive: true });
    const [predicate, params] = h.txQb.where.mock.calls[0] as [string, Record<string, unknown>];
    // Without this clause the UPDATE is unconditional and the race stays open.
    expect(predicate).toContain('"proServiceQuoteActive" = false');
    // Org-scoping invariant: every tenant-scoped UPDATE carries organizationId.
    expect(predicate).toContain('"organizationId" = :orgId');
    expect(params).toEqual({ flowId: 'f1', orgId: 'o1' });
  });

  it('claims the flag BEFORE inserting the quote, so a failed insert rolls the claim back with it', async () => {
    const h = await buildHarness();
    await h.svc.submit(submitArgs());
    expect(h.txCallLog).toEqual(['claim', 'save']);
  });

  it('throws ActiveRequestError and inserts NOTHING when the claim matches zero rows (concurrent submit won)', async () => {
    // The replica pre-check passed (flag false there) but the writer disagrees —
    // exactly the interleaving the TOCTOU race produces.
    const h = await buildHarness({ claimAffected: 0 });

    await expect(h.svc.submit(submitArgs())).rejects.toBeInstanceOf(ActiveRequestError);
    expect(h.txEm.save).not.toHaveBeenCalled();
    expect(h.events.emit).not.toHaveBeenCalled();
  });

  it('negative control: an affected count of 1 lets the submit through and emits the event', async () => {
    const h = await buildHarness({ claimAffected: 1 });
    const saved = await h.svc.submit(submitArgs());
    expect(saved.id).toBe('q1');
    expect(h.txEm.save).toHaveBeenCalledTimes(1);
    expect(h.events.emit).toHaveBeenCalledWith('pro_service_quote.submitted', expect.objectContaining({ quoteId: 'q1' }));
  });

  it('translates the partial-unique-index violation (23505) into ActiveRequestError, not a 500', async () => {
    // Belt-and-braces path: the flag had drifted out of sync with the quote
    // rows, so the claim succeeded but UQ_pro_service_quotes_flow_active fired.
    const violation = new QueryFailedError('INSERT', [], new Error('duplicate key value')) as QueryFailedError & { code?: string };
    violation.code = '23505';
    const h = await buildHarness({ saveImpl: jest.fn().mockRejectedValue(violation) });

    await expect(h.svc.submit(submitArgs())).rejects.toBeInstanceOf(ActiveRequestError);
  });

  it('negative control: a non-unique-violation DB error propagates unchanged (never masked as a 409)', async () => {
    const other = new QueryFailedError('INSERT', [], new Error('deadlock detected')) as QueryFailedError & { code?: string };
    other.code = '40P01';
    const h = await buildHarness({ saveImpl: jest.fn().mockRejectedValue(other) });

    await expect(h.svc.submit(submitArgs())).rejects.toBe(other);
  });
});

// ─── proservicequ-1-3: minutes are recomputed server-side ───────────────────
/**
 * submit() persisted `body.minutesLow`/`minutesHigh` straight from the client.
 * `@IsInt() @Min(0)` only bounds the shape — a caller could post any effort
 * band it liked, and those minutes are multiplied by the rate band to produce
 * the quoted price. preview() already computed them server-side; submit() now
 * runs the same loadFlowNodes + aggregateMinutes path and persists that.
 */
describe('ProServiceQuoteService.submit — persists server-recomputed minutes (proservicequ-1-3)', () => {
  const inflated = { minutesLow: 1, minutesHigh: 2, headlineSummary: 'h', narrative: 'n' };

  it('persists the server aggregate and IGNORES the client-supplied minutes', async () => {
    const h = await buildHarness({ estimate: { aggregateMinutes: jest.fn().mockReturnValue({ low: 45, high: 90, breakdown: [] }), computeCost: jest.fn() } });

    const saved = await h.svc.submit(submitArgs(inflated));

    expect(saved.estimatedMinutesLow).toBe(45);
    expect(saved.estimatedMinutesHigh).toBe(90);
    // Negative control: the client's numbers must not appear anywhere on the row.
    expect(saved.estimatedMinutesLow).not.toBe(1);
    expect(saved.estimatedMinutesHigh).not.toBe(2);
  });

  it('emits the submitted event with the server minutes, not the client ones', async () => {
    const h = await buildHarness({ estimate: { aggregateMinutes: jest.fn().mockReturnValue({ low: 45, high: 90, breakdown: [] }), computeCost: jest.fn() } });

    await h.svc.submit(submitArgs(inflated));

    expect(h.events.emit).toHaveBeenCalledWith('pro_service_quote.submitted', expect.objectContaining({ estimatedMinutesLow: 45, estimatedMinutesHigh: 90 }));
  });

  it('recomputes from the flow graph through the same path preview() uses (version read + minutes overrides)', async () => {
    const aggregateMinutes = jest.fn().mockReturnValue({ low: 45, high: 90, breakdown: [] });
    const overrides = new Map([['echo', { low: 7, high: 9 }]]);
    const h = await buildHarness({
      flowRow: { flowId: 'f1', organizationId: 'o1', proServiceQuoteActive: false, name: 'Flow', publishedVersionId: 'ver-1', draftVersionId: null },
      versionRow: { flowVersionId: 'ver-1', data: { nodes: [{ data: { componentId: 'echo' } }], edges: [] } },
      minutesMap: overrides,
      estimate: { aggregateMinutes, computeCost: jest.fn() },
    });

    await h.svc.submit(submitArgs(inflated));

    // Org-scoped version read (loadFlowNodes-org-predicate holds on this path too).
    expect(h.versionReadRepo.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ flowVersionId: 'ver-1', organizationId: 'o1' }) as Record<string, unknown> }));
    expect(aggregateMinutes).toHaveBeenCalledWith([{ data: { componentId: 'echo' } }], overrides);
  });

  it('still accepts (and simply ignores) the DTO minute fields — web echoes preview() back and must not start 400ing', async () => {
    const h = await buildHarness({ estimate: { aggregateMinutes: jest.fn().mockReturnValue({ low: 45, high: 90, breakdown: [] }), computeCost: jest.fn() } });
    await expect(h.svc.submit(submitArgs({ ...inflated, minutesLow: 999999, minutesHigh: 999999 }))).resolves.toMatchObject({ estimatedMinutesLow: 45 });
  });
});

// ─── proservicequ-1-5: dead surface removed ─────────────────────────────────
describe('ProServiceQuoteService — dead surface removed (proservicequ-1-5)', () => {
  it('constructs without a default-connection Flow repository (flowWriteRepo injection removed)', async () => {
    // buildHarness deliberately omits getRepositoryToken(Flow); if the ctor
    // still asked for it, compile() would reject with a resolution error.
    const h = await buildHarness();
    expect(h.svc).toBeInstanceOf(ProServiceQuoteService);
  });

  it('PatchArgs no longer requires the never-read isAdmin flag (compile-time guard)', async () => {
    // Typed WITHOUT a cast: if `isAdmin` were still a required member of
    // PatchArgs this assignment fails `npm run typecheck`, which `npm test` runs
    // before jest. The controller hardcoded `isAdmin: false` and patchOrg never
    // read it, so the field only ever implied an authorization input that did
    // not exist.
    const args: Parameters<ProServiceQuoteService['patchOrg']>[0] = {
      organizationId: 'o1',
      quoteId: 'q1',
      actorUserId: 'u1',
      actorIsRequester: true,
      body: {},
    };
    const h = await buildHarness({ quoteRow: { id: 'q1', organizationId: 'o1', flowId: 'f1', status: QuoteStatusENUM.OPEN, requesterUserId: 'u1' } });
    await expect(h.svc.patchOrg(args)).resolves.toMatchObject({ id: 'q1' });
  });
});

// ─── proservicequ-1-6: boot-time key validation + single settings read ──────
describe('ProServiceQuoteService.onApplicationBootstrap — key VALIDITY, not just presence (proservicequ-1-6)', () => {
  it('throws when PRO_SERVICE_WEBHOOK_KEY is unset', async () => {
    const h = await buildHarness();
    delete process.env.PRO_SERVICE_WEBHOOK_KEY;
    expect(() => h.svc.onApplicationBootstrap()).toThrow(/must be set/);
  });

  it('throws when the key is present but NOT 32 bytes of hex (the case a presence check waved through)', async () => {
    const h = await buildHarness();
    // Passes `if (!process.env.X)` but blows up inside createCipheriv on the
    // first real submit — i.e. in front of a user, hours after boot.
    process.env.PRO_SERVICE_WEBHOOK_KEY = 'test-key-32chars-padding-padding1';
    expect(() => h.svc.onApplicationBootstrap()).toThrow(/32 bytes of hex/);
  });

  it('throws on a hex key of the wrong LENGTH (truncated paste)', async () => {
    const h = await buildHarness();
    process.env.PRO_SERVICE_WEBHOOK_KEY = 'a'.repeat(32);
    expect(() => h.svc.onApplicationBootstrap()).toThrow(/32 bytes of hex/);
  });

  it('negative control: a valid 64-char hex key boots cleanly', async () => {
    const h = await buildHarness();
    process.env.PRO_SERVICE_WEBHOOK_KEY = VALID_HEX_KEY;
    expect(() => h.svc.onApplicationBootstrap()).not.toThrow();
  });

  it('reads the settings singleton ONCE per submit — the webhook block reuses the row fetched for the rate band', async () => {
    const encrypted = encryptSecret('hook-secret', VALID_HEX_KEY);
    const h = await buildHarness({ settingsRow: { webhookUrl: 'https://hook.example.com', webhookSecretEncrypted: encrypted } });

    await h.svc.submit(submitArgs());

    // readSingleton() writes on a fresh DB, so it goes to the WRITER — a second
    // call per submit was a needless writer round-trip.
    expect(h.settings.readSingleton).toHaveBeenCalledTimes(1);
  });
});

// ─── proservicequ-1-7: previously untested surface ──────────────────────────
describe('ProServiceQuoteService.list — pagination (proservicequ-1-7)', () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `q${i + 1}`, organizationId: 'o1' }));

  it('over-fetches by one, trims to the page size, and returns the last KEPT row as nextCursor', async () => {
    const h = await buildHarness({ listRows: rows(3) });

    const out = await h.svc.list({ organizationId: 'o1', limit: 2 });

    expect(h.readRepo.find).toHaveBeenCalledWith(expect.objectContaining({ take: 3 })); // limit + 1
    expect(out.items.map((q) => q.id)).toEqual(['q1', 'q2']); // the probe row is dropped
    expect(out.nextCursor).toBe('q2'); // last KEPT row, not the probe row q3
  });

  it('returns nextCursor null on the last page (no over-fetched row came back)', async () => {
    const h = await buildHarness({ listRows: rows(2) });

    const out = await h.svc.list({ organizationId: 'o1', limit: 2 });

    expect(out.items).toHaveLength(2);
    expect(out.nextCursor).toBeNull();
  });

  it('clamps the page size into [1, 200]', async () => {
    const low = await buildHarness({ listRows: [] });
    await low.svc.list({ organizationId: 'o1', limit: 0 });
    expect(low.readRepo.find).toHaveBeenCalledWith(expect.objectContaining({ take: 2 })); // clamped to 1, +1

    const high = await buildHarness({ listRows: [] });
    await high.svc.list({ organizationId: 'o1', limit: 9999 });
    expect(high.readRepo.find).toHaveBeenCalledWith(expect.objectContaining({ take: 201 })); // clamped to 200, +1
  });

  it('applies status and cursor filters on top of the mandatory org predicate', async () => {
    const h = await buildHarness({ listRows: [] });

    await h.svc.list({ organizationId: 'o1', status: QuoteStatusENUM.OPEN, limit: 10, cursor: 'q9' });

    const arg = (h.readRepo.find.mock.calls as unknown as [{ where: Record<string, unknown>; order: Record<string, unknown> }][])[0][0];
    expect(arg.where).toMatchObject({ organizationId: 'o1', status: QuoteStatusENUM.OPEN });
    expect(arg.where.id).toEqual(LessThan('q9'));
    expect(arg.order).toEqual({ id: 'DESC' });
  });

  it('omits the status predicate entirely when no status is given (rather than matching on undefined)', async () => {
    const h = await buildHarness({ listRows: [] });
    await h.svc.list({ organizationId: 'o1', limit: 10 });
    const arg = (h.readRepo.find.mock.calls as unknown as [{ where: Record<string, unknown> }][])[0][0];
    expect(arg.where).not.toHaveProperty('status');
    expect(arg.where).not.toHaveProperty('id');
  });
});

describe('ProServiceQuoteService.listAll — cross-org admin list (proservicequ-1-7)', () => {
  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `q${i + 1}`,
      organizationId: 'o1',
      flowId: 'f1',
      requesterUserId: 'u1',
      status: QuoteStatusENUM.OPEN,
      assignedAdminUserId: null,
      estimatedMinutesLow: 10,
      estimatedMinutesHigh: 20,
      rateLowPerHour: null,
      rateHighPerHour: null,
      headlineSummary: 'h',
      narrative: 'n',
      conversationSummary: null,
      orgNotes: null,
      adminNotes: 'internal',
      submittedAt: new Date('2026-07-01T00:00:00.000Z'),
      inProgressAt: null,
      closedAt: null,
      closedByUserId: null,
      closeReason: null,
      createdAt: new Date('2026-07-01T00:00:00.000Z'),
      updatedAt: new Date('2026-07-01T00:00:00.000Z'),
    }));

  it('carries the @cross-org marker so the dev/CI MissingOrgFilterGuard allows the org-unscoped read', async () => {
    const h = await buildHarness({ listAllRows: [] });
    await h.svc.listAll({ limit: 10 });
    expect(h.readQb.comment).toHaveBeenCalledWith(expect.stringContaining('@cross-org'));
  });

  it('over-fetches by one, trims, and returns the last KEPT row as nextCursor', async () => {
    const h = await buildHarness({ listAllRows: rows(3) });

    const out = await h.svc.listAll({ limit: 2 });

    expect(h.readQb.take).toHaveBeenCalledWith(3); // limit + 1
    expect(out.items.map((q) => q.id)).toEqual(['q1', 'q2']);
    expect(out.nextCursor).toBe('q2');
  });

  it('returns nextCursor null on the last page', async () => {
    const h = await buildHarness({ listAllRows: rows(2) });
    const out = await h.svc.listAll({ limit: 2 });
    expect(out.items).toHaveLength(2);
    expect(out.nextCursor).toBeNull();
  });

  it('clamps the page size into [1, 200]', async () => {
    const low = await buildHarness({ listAllRows: [] });
    await low.svc.listAll({ limit: -5 });
    expect(low.readQb.take).toHaveBeenCalledWith(2);

    const high = await buildHarness({ listAllRows: [] });
    await high.svc.listAll({ limit: 9999 });
    expect(high.readQb.take).toHaveBeenCalledWith(201);
  });

  it('applies status / orgId / cursor filters as parameterised predicates', async () => {
    const h = await buildHarness({ listAllRows: [] });

    await h.svc.listAll({ status: QuoteStatusENUM.IN_PROGRESS, orgId: 'o7', cursor: 'q9', limit: 10 });

    const andWhereCalls = h.readQb.andWhere.mock.calls as unknown as [string, Record<string, unknown>][];
    expect(andWhereCalls.map((c) => c[0])).toEqual(['q.status = :status', 'q.organizationId = :orgId', 'q.id < :cursor']);
    const params = Object.assign({}, ...andWhereCalls.map((c) => c[1])) as Record<string, unknown>;
    expect(params).toEqual({ status: QuoteStatusENUM.IN_PROGRESS, orgId: 'o7', cursor: 'q9' });
    expect(h.readQb.orderBy).toHaveBeenCalledWith('q.id', 'DESC');
  });

  it('adds NO predicates when no filters are supplied (a true cross-org listing)', async () => {
    const h = await buildHarness({ listAllRows: [] });
    await h.svc.listAll({ limit: 10 });
    expect(h.readQb.andWhere).not.toHaveBeenCalled();
  });

  it('projects rows through the ADMIN-facing toRead — adminNotes is present on this surface', async () => {
    const h = await buildHarness({ listAllRows: rows(1) });
    const out = await h.svc.listAll({ limit: 10 });
    // listAll is the platform-admin surface; adminNotes is intentionally
    // included here and intentionally absent from every org-facing route.
    expect(out.items[0].adminNotes).toBe('internal');
    expect(out.items[0].submittedAt).toBe('2026-07-01T00:00:00.000Z'); // Dates serialised
  });
});

describe('ProServiceQuoteService.getAny — cross-org admin read by id (proservicequ-1-7)', () => {
  it('looks the quote up by id ONLY, under the @cross-org marker', async () => {
    const h = await buildHarness({ quoteRow: { id: 'q1', organizationId: 'other-org' } });

    const row = await h.svc.getAny('q1');

    expect(h.readQb.comment).toHaveBeenCalledWith(expect.stringContaining('@cross-org'));
    expect(h.readQb.where).toHaveBeenCalledWith('q.id = :quoteId', { quoteId: 'q1' });
    // Deliberately org-unscoped: a platform admin reads any org's quote.
    expect(row).toMatchObject({ id: 'q1', organizationId: 'other-org' });
  });

  it('returns null (does not throw) for an unknown id — the controller owns the 404', async () => {
    const h = await buildHarness({ quoteRow: null });
    await expect(h.svc.getAny('nope')).resolves.toBeNull();
  });
});

describe('ProServiceQuoteService.preview — rate / cost / text composition (proservicequ-1-7)', () => {
  /**
   * Uses the REAL EstimateService so the aggregation and the minutes→cost
   * arithmetic are actually exercised; a mocked estimate would let a wrong
   * formula pass.
   */
  async function previewHarness(rateBand: { low: string | null; high: string | null }) {
    return buildHarness({
      flowRow: { flowId: 'f1', organizationId: 'o1', proServiceQuoteActive: false, name: 'Nightly sync', publishedVersionId: 'ver-1', draftVersionId: null },
      versionRow: {
        flowVersionId: 'ver-1',
        data: { nodes: [{ data: { componentId: 'http' } }, { data: { componentId: 'http' } }, { data: { componentId: 'llm' } }], edges: [] },
      },
      minutesMap: new Map([['http', { low: 15, high: 30 }]]), // llm falls back to the 30/60 defaults
      estimate: 'real',
      rateBand,
      quoteText: { headlineSummary: 'Two HTTP calls and an LLM step', narrative: 'Long form.', conversationSummary: 'Chat recap.' },
    });
  }

  it('aggregates per component type, then prices the band at (minutes / 60) * rate', async () => {
    const h = await previewHarness({ low: '90.00', high: '150.00' });

    const out = await h.svc.preview({ organizationId: 'o1', flowId: 'f1' });

    // 2 × http @15/30 = 30/60; 1 × llm @ defaults = 30/60 → 60 low, 120 high.
    expect(out.minutesLow).toBe(60);
    expect(out.minutesHigh).toBe(120);
    expect(out.rateLowPerHour).toBe('90.00');
    expect(out.rateHighPerHour).toBe('150.00');
    expect(out.costLow).toBe('90.00'); // (60/60) * 90
    expect(out.costHigh).toBe('300.00'); // (120/60) * 150
  });

  it('returns a per-type breakdown with the overridden and default minutes summed separately', async () => {
    const h = await previewHarness({ low: '90.00', high: '150.00' });

    const out = await h.svc.preview({ organizationId: 'o1', flowId: 'f1' });

    expect(out.componentBreakdown).toEqual([
      { type: 'http', minutesLow: 30, minutesHigh: 60 },
      { type: 'llm', minutesLow: 30, minutesHigh: 60 },
    ]);
  });

  it('carries the LLM-authored text through unchanged and hands the breakdown to the generator', async () => {
    const h = await previewHarness({ low: '90.00', high: '150.00' });

    const out = await h.svc.preview({ organizationId: 'o1', flowId: 'f1' });

    expect(out).toMatchObject({ headlineSummary: 'Two HTTP calls and an LLM step', narrative: 'Long form.', conversationSummary: 'Chat recap.' });
    expect(h.quoteTextGenerate).toHaveBeenCalledWith({
      flowName: 'Nightly sync',
      componentBreakdown: out.componentBreakdown,
      organizationId: 'o1',
      flowId: 'f1',
    });
  });

  it('nulls both costs when no rate band is configured (rather than emitting NaN)', async () => {
    const h = await previewHarness({ low: null, high: null });

    const out = await h.svc.preview({ organizationId: 'o1', flowId: 'f1' });

    expect(out.minutesLow).toBe(60); // minutes are still computed
    expect(out.costLow).toBeNull();
    expect(out.costHigh).toBeNull();
  });

  it('refuses to preview while a quote is already active for the flow', async () => {
    const h = await buildHarness({ flowRow: { flowId: 'f1', organizationId: 'o1', proServiceQuoteActive: true, name: 'Flow' } });
    await expect(h.svc.preview({ organizationId: 'o1', flowId: 'f1' })).rejects.toBeInstanceOf(ActiveRequestError);
  });

  it('404s for a flow that is not in the caller org', async () => {
    const h = await buildHarness({ flowRow: null });
    await expect(h.svc.preview({ organizationId: 'o1', flowId: 'f1' })).rejects.toBeInstanceOf(NotFoundException);
    expect(h.flowReadRepo.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId: 'o1' }) as Record<string, unknown> }));
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// roulette 2026-08-16-proservicequote findings psq-1 / psq-2 / psq-5
// ═══════════════════════════════════════════════════════════════════════════

// ─── psq-1: patch-path status transitions are a compare-and-set ─────────────
/**
 * patchOrg / patchAdmin loaded the quote OUTSIDE the transaction, ran the
 * transition guard on that snapshot, then persisted with a plain em.save
 * (UPDATE-by-PK, no `WHERE status = expected`). Two concurrent closes both
 * observed OPEN, both passed the guard, both UPDATE'd to CLOSED and both emitted
 * `pro_service_quote.closed` (duplicate audit rows / notifications; an
 * interleaved admin-IN_PROGRESS + requester-CLOSE could drift the flow flag).
 * The fix adds an in-transaction compare-and-set — SET status = to WHERE id AND
 * status = the observed status — requiring affected === 1, matching submit()'s
 * conditional flag claim.
 */
describe('ProServiceQuoteService — patch status transitions are a compare-and-set (psq-1)', () => {
  const openRow = () => ({ id: 'q1', organizationId: 'o1', flowId: 'f1', status: QuoteStatusENUM.OPEN, requesterUserId: 'u1', closedAt: null, closedByUserId: null });

  it('patchOrg close: the transition UPDATE is CONDITIONAL on the observed status', async () => {
    const h = await buildHarness({ quoteRow: openRow() });
    await h.svc.patchOrg({ organizationId: 'o1', quoteId: 'q1', actorUserId: 'u1', actorIsRequester: true, body: { status: QuoteStatusENUM.CLOSED } });

    expect(h.txQb.update).toHaveBeenCalledWith(ProServiceQuote);
    const [predicate, params] = h.txQb.where.mock.calls[0] as [string, Record<string, unknown>];
    // Without the status predicate the UPDATE is unconditional and the race stays open.
    expect(predicate).toContain('status = :from');
    expect(params).toMatchObject({ id: 'q1', from: QuoteStatusENUM.OPEN });
  });

  it('patchOrg close winner: exactly ONE pro_service_quote.closed is emitted', async () => {
    const h = await buildHarness({ quoteRow: openRow() });
    await h.svc.patchOrg({ organizationId: 'o1', quoteId: 'q1', actorUserId: 'u1', actorIsRequester: true, body: { status: QuoteStatusENUM.CLOSED } });
    const closed = h.events.emit.mock.calls.filter((c) => c[0] === 'pro_service_quote.closed');
    expect(closed).toHaveLength(1);
  });

  it('patchOrg close loser (claim matches zero rows): throws ConcurrentModificationError, saves NOTHING, emits NOTHING', async () => {
    const h = await buildHarness({ quoteRow: openRow(), claimAffected: 0 });
    await expect(h.svc.patchOrg({ organizationId: 'o1', quoteId: 'q1', actorUserId: 'u1', actorIsRequester: true, body: { status: QuoteStatusENUM.CLOSED } })).rejects.toBeInstanceOf(ConcurrentModificationError);
    expect(h.txEm.update).not.toHaveBeenCalled();
    expect(h.events.emit).not.toHaveBeenCalledWith('pro_service_quote.closed', expect.anything());
  });

  it('patchAdmin close loser (claim matches zero rows): throws ConcurrentModificationError, does not double-emit', async () => {
    const h = await buildHarness({ quoteRow: openRow(), claimAffected: 0 });
    await expect(h.svc.patchAdmin({ quoteId: 'q1', actorUserId: 'admin-1', body: { status: QuoteStatusENUM.CLOSED } })).rejects.toBeInstanceOf(ConcurrentModificationError);
    expect(h.txEm.update).not.toHaveBeenCalled();
    expect(h.events.emit).not.toHaveBeenCalledWith('pro_service_quote.closed', expect.anything());
  });

  it('negative control: a winning claim (affected 1) lets patchAdmin IN_PROGRESS through and emits once', async () => {
    const h = await buildHarness({ quoteRow: openRow() });
    await h.svc.patchAdmin({ quoteId: 'q1', actorUserId: 'admin-1', body: { status: QuoteStatusENUM.IN_PROGRESS } });
    const inProgress = h.events.emit.mock.calls.filter((c) => c[0] === 'pro_service_quote.in_progress');
    expect(inProgress).toHaveLength(1);
  });
});

// ─── psq-2: patchAdmin persists orgNotes (was silently dropped) ─────────────
describe('ProServiceQuoteService.patchAdmin — persists orgNotes (psq-2)', () => {
  const row = () => ({ id: 'q1', organizationId: 'o1', flowId: 'f1', status: QuoteStatusENUM.OPEN, requesterUserId: 'u1', adminNotes: null, orgNotes: null });

  it('writes the columns that it changes only (svc-089-01)', async () => {
    const h = await buildHarness({ quoteRow: row() });
    await h.svc.patchAdmin({ quoteId: 'q1', actorUserId: 'admin-1', body: { adminNotes: 'admin note' } });
    expect(h.txEm.update.mock.calls).toEqual([[ProServiceQuote, { id: 'q1', organizationId: 'o1' }, { adminNotes: 'admin note' }]]);
  });

  it('writes body.orgNotes and emits notes_updated with field=orgNotes', async () => {
    const h = await buildHarness({ quoteRow: row() });
    const saved = await h.svc.patchAdmin({ quoteId: 'q1', actorUserId: 'admin-1', body: { orgNotes: 'admin-authored org note' } });
    expect(saved.orgNotes).toBe('admin-authored org note');
    expect(h.events.emit).toHaveBeenCalledWith('pro_service_quote.notes_updated', expect.objectContaining({ quoteId: 'q1', field: 'orgNotes' }));
  });

  it('still writes adminNotes independently (both notes in one PATCH → two field-scoped events)', async () => {
    const h = await buildHarness({ quoteRow: row() });
    await h.svc.patchAdmin({ quoteId: 'q1', actorUserId: 'admin-1', body: { orgNotes: 'org note', adminNotes: 'admin note' } });
    const fields = h.events.emit.mock.calls.filter((c) => c[0] === 'pro_service_quote.notes_updated').map((c) => (c[1] as { field: string }).field);
    expect(fields).toEqual(expect.arrayContaining(['adminNotes', 'orgNotes']));
  });
});

// ─── psq-5: assignedAdminUserId must reference a platform admin ─────────────
/**
 * assignedAdminUserId was written straight from the @IsUUID()-only DTO with no
 * check that the target holds a platform-admin RoleMembership — a valid-but-
 * nonexistent UUID hit the assignedAdmin FK and raised QueryFailedError (23503)
 * the domain-error mapper does not translate, so an operator input error
 * surfaced as a 500. patchAdmin now verifies the assignee's membership (same
 * shape PlatformAdminGuard requires of the actor) and 400s on a miss.
 */
describe('ProServiceQuoteService.patchAdmin — assignee must be a platform admin (psq-5)', () => {
  const row = () => ({ id: 'q1', organizationId: 'o1', flowId: 'f1', status: QuoteStatusENUM.OPEN, requesterUserId: 'u1' });
  const UUID = '11111111-1111-1111-1111-111111111111';

  it('rejects a nonexistent / non-admin assignee with a 400, before any write (no FK 500)', async () => {
    const h = await buildHarness({ quoteRow: row(), membershipRow: null });
    await expect(h.svc.patchAdmin({ quoteId: 'q1', actorUserId: 'admin-1', body: { assignedAdminUserId: UUID } })).rejects.toBeInstanceOf(BadRequestException);
    expect(h.txEm.update).not.toHaveBeenCalled();
  });

  it('assigns when the assignee holds a PLATFORM_ADMIN membership + emits assigned, scoped to a platform (org-null) active membership', async () => {
    const h = await buildHarness({ quoteRow: row(), membershipRow: { role: { roleENUM: RoleENUM.PLATFORM_ADMIN } } });
    const saved = await h.svc.patchAdmin({ quoteId: 'q1', actorUserId: 'admin-1', body: { assignedAdminUserId: UUID } });
    expect(saved.assignedAdminUserId).toBe(UUID);
    expect(h.events.emit).toHaveBeenCalledWith('pro_service_quote.assigned', expect.objectContaining({ assignedAdminUserId: UUID }));
    expect(h.roleMembershipReadRepo.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ userId: UUID, isActive: true }) as Record<string, unknown> }));
  });

  it('accepts a SUPER_ADMIN assignee too', async () => {
    const h = await buildHarness({ quoteRow: row(), membershipRow: { role: { roleENUM: RoleENUM.SUPER_ADMIN } } });
    await expect(h.svc.patchAdmin({ quoteId: 'q1', actorUserId: 'admin-1', body: { assignedAdminUserId: UUID } })).resolves.toMatchObject({ assignedAdminUserId: UUID });
  });

  it('does NOT consult the membership repo when assignedAdminUserId is absent (IN_PROGRESS auto-assign to the trusted actor)', async () => {
    const h = await buildHarness({ quoteRow: row() });
    await h.svc.patchAdmin({ quoteId: 'q1', actorUserId: 'admin-1', body: { status: QuoteStatusENUM.IN_PROGRESS } });
    expect(h.roleMembershipReadRepo.findOne).not.toHaveBeenCalled();
  });
});
