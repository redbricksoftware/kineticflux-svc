import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ProServiceQuote, ProServiceQuoteSettings, OrgProServiceConfig, ComponentIntegrationMinutes, Flow, FlowVersion, Organization, User, QuoteStatusENUM } from '@kineticflux/shared-dto';
import { ProServiceQuoteService } from './pro-service-quote.service.js';
import { ActiveRequestError } from '../errors.js';
import { EstimateService } from './estimate.service.js';
import { QuoteTextService } from './quote-text.service.js';
import { ProServiceQuoteSettingsService } from './pro-service-quote-settings.service.js';
import { WebhookService } from './webhook.service.js';

const repoMock = () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  save: jest.fn((row) => Promise.resolve({ ...row, id: 'q1' })),
  create: jest.fn((row) => row),
  update: jest.fn(),
  count: jest.fn().mockResolvedValue(0),
});

describe('ProServiceQuoteService.submit', () => {
  let svc: ProServiceQuoteService;
  let flowRepo: ReturnType<typeof repoMock>;
  let quoteRepo: ReturnType<typeof repoMock>;
  let versionRepo: ReturnType<typeof repoMock>;
  let eventEmitter: { emit: jest.Mock };

  beforeEach(async () => {
    flowRepo = repoMock();
    quoteRepo = repoMock();
    versionRepo = repoMock();
    eventEmitter = { emit: jest.fn() };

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
        { provide: EventEmitter2, useValue: eventEmitter },
      ],
    }).compile();
    svc = moduleRef.get(ProServiceQuoteService);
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

  it('persists, sets flow.proServiceQuoteActive=true, and emits submitted event', async () => {
    flowRepo.findOne.mockResolvedValue({ flowId: 'f1', organizationId: 'o1', proServiceQuoteActive: false, name: 'Flow' });
    const result = await svc.submit({
      organizationId: 'o1',
      flowId: 'f1',
      requesterUserId: 'u1',
      body: { minutesLow: 10, minutesHigh: 20, headlineSummary: 'h', narrative: 'n' },
    });
    expect(result.id).toBe('q1');
    expect(flowRepo.update).toHaveBeenCalledWith({ flowId: 'f1' }, expect.objectContaining({ proServiceQuoteActive: true }));
    expect(eventEmitter.emit).toHaveBeenCalledWith('pro_service_quote.submitted', expect.objectContaining({ organizationId: 'o1', actorUserId: 'u1' }));
  });
});
