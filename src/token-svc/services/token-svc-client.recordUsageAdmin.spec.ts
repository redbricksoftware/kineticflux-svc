import { ConfigService } from '@nestjs/config';
import { BadGatewayException } from '@nestjs/common';
import nock from 'nock';
import { ProviderSourceENUM } from '@kineticflux/shared-dto/enums/providerSource.enum';
import { TokenSvcClientService } from './token-svc-client.service.js';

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
    ).rejects.toBeInstanceOf(BadGatewayException);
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
});
