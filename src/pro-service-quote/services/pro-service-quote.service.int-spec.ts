import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { Flow, Organization, ProServiceQuote, QuoteCloseReasonENUM, QuoteStatusENUM, User } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../entities.js';
import { installMissingOrgFilterGuard } from '../../assist/guards/missing-org-filter.guard.js';
import { ProServiceQuoteService } from './pro-service-quote.service.js';

/** On Postgres, with the guard that main.ts installs wherever NODE_ENV is not production (svc-1018-01). */
describe('ProServiceQuoteService with the organization guard on (real DB)', () => {
  let dataSource: DataSource;
  let service: ProServiceQuoteService;
  let quote: ProServiceQuote;
  let requester: User;

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: process.env.DB_NAME ?? 'kineticflux_svc_test',
      entities: [...ENTITIES],
      synchronize: false,
    });
    await dataSource.initialize();
    installMissingOrgFilterGuard(dataSource);
    const quotes = dataSource.getRepository(ProServiceQuote);
    service = Object.assign(Object.create(ProServiceQuoteService.prototype) as object, { dataSource, writeRepo: quotes, readRepo: quotes, events: { emit: jest.fn() } }) as unknown as ProServiceQuoteService;
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) await dataSource.destroy();
  });

  beforeEach(async () => {
    const em = dataSource.manager;
    const { organizationId } = await em.save(Organization, em.create(Organization, { name: 'quotes', slug: `quotes-${randomUUID()}` }));
    requester = await em.save(User, em.create(User, { emailOrUserName: `${randomUUID()}@example.invalid`, name: 'A B', password: 'x' }));
    const { flowId } = await em.save(Flow, em.create(Flow, { organizationId, name: 'quoted', isActive: true, proServiceQuoteActive: true }));
    quote = await em.save(
      ProServiceQuote,
      em.create(ProServiceQuote, { organizationId, flowId, requesterUserId: requester.userId, status: QuoteStatusENUM.OPEN, estimatedMinutesLow: 1, estimatedMinutesHigh: 2, headlineSummary: 'h', narrative: 'n', submittedAt: new Date() }),
    );
  });

  afterEach(async () => {
    await dataSource.getRepository(ProServiceQuote).delete({ organizationId: quote.organizationId });
    await dataSource.getRepository(Flow).delete({ organizationId: quote.organizationId });
    await dataSource.getRepository(Organization).delete({ organizationId: quote.organizationId });
    await dataSource.getRepository(User).delete({ userId: requester.userId });
  });

  const flowIsFree = async () => !(await dataSource.getRepository(Flow).findOneByOrFail({ flowId: quote.flowId!, organizationId: quote.organizationId })).proServiceQuoteActive;

  it('the person who asked closes the quote', async () => {
    const closed = await service.patchOrg({ quoteId: quote.id, organizationId: quote.organizationId, actorUserId: requester.userId, actorIsRequester: true, body: { status: QuoteStatusENUM.CLOSED } });
    expect(closed).toMatchObject({ status: QuoteStatusENUM.CLOSED, closeReason: QuoteCloseReasonENUM.REJECTED_BY_REQUESTER });
    expect(await flowIsFree()).toBe(true);
  });

  it('an administrator takes the quote and closes it', async () => {
    const change = (status: QuoteStatusENUM) => service.patchAdmin({ quoteId: quote.id, actorUserId: requester.userId, body: { status } });
    expect(await change(QuoteStatusENUM.IN_PROGRESS)).toMatchObject({ status: QuoteStatusENUM.IN_PROGRESS, assignedAdminUserId: requester.userId });
    expect(await flowIsFree()).toBe(false);
    expect(await change(QuoteStatusENUM.CLOSED)).toMatchObject({ status: QuoteStatusENUM.CLOSED, closeReason: QuoteCloseReasonENUM.RESOLVED });
    expect(await flowIsFree()).toBe(true);
  });
});
