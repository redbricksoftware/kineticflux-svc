import { NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { ProServiceQuote, Flow, FlowVersion, Organization, User } from '@kineticflux/shared-dto';
import { ProServiceQuoteService } from './pro-service-quote.service.js';
import { ActiveRequestError } from '../errors.js';
import { EstimateService } from './estimate.service.js';
import { QuoteTextService } from './quote-text.service.js';
import { ProServiceQuoteSettingsService } from './pro-service-quote-settings.service.js';
import { WebhookService } from './webhook.service.js';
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
