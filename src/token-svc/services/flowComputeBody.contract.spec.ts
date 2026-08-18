/**
 * Wire-contract guard for the svc → token-svc flow-compute POST body.
 *
 * token-svc validates the incoming body under `{ whitelist, forbidNonWhitelisted }`
 * against shared-dto's `PostAdminFlowComputeDTO`. An undeclared key does not get
 * dropped — it 400s the whole POST, so the run silently fails to bill and the
 * sweep then re-drives a body that can never succeed. Pinning the exact body
 * FlowComputeChargeService builds against the real DTO turns that into a build
 * failure here instead of a 400 in production.
 *
 * Sibling of `flow-diagnosis/services/diagnosisUsageBody.contract.spec.ts`.
 */
import { ConfigService } from '@nestjs/config';
import { BadRequestException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import nock from 'nock';
import { PostAdminFlowComputeDTO } from '@kineticflux/shared-dto/token-svc/flowCompute.dto';
import { isPermanentTokenSvcError } from '../tokenSvcErrorClass.js';
import { TokenSvcClientService } from './token-svc-client.service.js';

const VALIDATION_OPTS = { whitelist: true, forbidNonWhitelisted: true };

const ORG_ID = '00000000-0000-4000-8000-000000000000';
const RUN_ID = '11111111-1111-4111-8111-111111111111';

/** The exact shape FlowComputeChargeService builds (Task 3). */
function flowComputeBody(overrides: Record<string, unknown> = {}) {
  return {
    orgId: ORG_ID,
    flowRunId: RUN_ID,
    durationMs: '900000',
    occurredAt: '2026-08-01T00:00:00.000Z',
    idempotencyKey: RUN_ID,
    metadata: { status: 'COMPLETED', source: 'terminal-listener' },
    ...overrides,
  };
}

describe('svc → token-svc flow-compute body ⟷ PostAdminFlowComputeDTO contract', () => {
  it('validates the canonical charge body', () => {
    expect(validateSync(plainToInstance(PostAdminFlowComputeDTO, flowComputeBody()), VALIDATION_OPTS)).toHaveLength(0);
  });

  it('validates without the optional idempotencyKey/metadata', () => {
    const bare = { orgId: ORG_ID, flowRunId: RUN_ID, durationMs: '0', occurredAt: '2026-08-01T00:00:00.000Z' };
    expect(validateSync(plainToInstance(PostAdminFlowComputeDTO, bare), VALIDATION_OPTS)).toHaveLength(0);
  });

  it('rejects an unknown top-level property — a stray field 400s the whole POST', () => {
    expect(validateSync(plainToInstance(PostAdminFlowComputeDTO, flowComputeBody({ injected: 'evil' })), VALIDATION_OPTS).length).toBeGreaterThan(0);
  });

  // Negative controls: prove each field is really validated, not a free string.
  it('rejects a non-UUID orgId / flowRunId', () => {
    expect(validateSync(plainToInstance(PostAdminFlowComputeDTO, flowComputeBody({ orgId: 'org-1' })), VALIDATION_OPTS).length).toBeGreaterThan(0);
    expect(validateSync(plainToInstance(PostAdminFlowComputeDTO, flowComputeBody({ flowRunId: 'run-1' })), VALIDATION_OPTS).length).toBeGreaterThan(0);
  });

  /**
   * durationMs is a string on the wire, not a number: it is a bigint-domain
   * quantity on token-svc's side. A caller that "helpfully" sends the raw
   * number would 400.
   */
  it('rejects a numeric durationMs and a negative one', () => {
    expect(validateSync(plainToInstance(PostAdminFlowComputeDTO, flowComputeBody({ durationMs: 900000 })), VALIDATION_OPTS).length).toBeGreaterThan(0);
    expect(validateSync(plainToInstance(PostAdminFlowComputeDTO, flowComputeBody({ durationMs: '-1' })), VALIDATION_OPTS).length).toBeGreaterThan(0);
  });

  it('rejects a Date object for occurredAt — it must already be an ISO string', () => {
    expect(validateSync(plainToInstance(PostAdminFlowComputeDTO, flowComputeBody({ occurredAt: new Date() })), VALIDATION_OPTS).length).toBeGreaterThan(0);
  });
});

describe('TokenSvcClientService.recordFlowComputeAdmin', () => {
  const baseUrl = 'http://token-svc.test';
  const adminKey = 'admin-test-key';
  let svc: TokenSvcClientService;

  beforeAll(() => nock.disableNetConnect());
  afterAll(() => {
    nock.enableNetConnect();
    nock.cleanAll();
  });
  afterEach(() => nock.cleanAll());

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

  it('POSTs the body verbatim to /v1/admin/flow-compute with the admin key', async () => {
    const scope = nock(baseUrl)
      .post('/v1/admin/flow-compute', (body: Record<string, unknown>) => body.orgId === ORG_ID && body.flowRunId === RUN_ID && body.durationMs === '900000' && body.idempotencyKey === RUN_ID)
      .matchHeader('x-admin-key', adminKey)
      .reply(201, { id: 'fc-1', creditsChargedMicro: '3000000', replayed: false });

    await expect(svc.recordFlowComputeAdmin(flowComputeBody() as unknown as PostAdminFlowComputeDTO)).resolves.toEqual({ id: 'fc-1', creditsChargedMicro: '3000000', replayed: false });
    expect(scope.isDone()).toBe(true);
  });

  it('surfaces replayed=true so the caller can tell an idempotent no-op from a fresh charge', async () => {
    nock(baseUrl).post('/v1/admin/flow-compute').reply(201, { id: 'fc-1', creditsChargedMicro: '3000000', replayed: true });
    await expect(svc.recordFlowComputeAdmin(flowComputeBody() as unknown as PostAdminFlowComputeDTO)).resolves.toMatchObject({ replayed: true });
  });

  /**
   * The client's `validateStatus` spans 200-499 so axios itself never throws on
   * a 4xx — but `run()` re-raises it as a typed HttpException, which is what the
   * charge service branches on. These pin that mapping, because "4xx is a defect
   * we must not retry" vs "5xx is transient, leave it for the sweep" is decided
   * entirely by which class comes back.
   */
  it('maps a 400 to a permanent BadRequestException', async () => {
    nock(baseUrl).post('/v1/admin/flow-compute').reply(400, { message: 'durationMs must be a number string' });
    const err = await svc.recordFlowComputeAdmin(flowComputeBody() as unknown as PostAdminFlowComputeDTO).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(isPermanentTokenSvcError(err)).toBe(true);
  });

  it('maps a 401 to a NON-permanent UnauthorizedException (admin-key rotation self-heals on the sweep)', async () => {
    nock(baseUrl).post('/v1/admin/flow-compute').reply(401, { message: 'bad key' });
    const err = await svc.recordFlowComputeAdmin(flowComputeBody() as unknown as PostAdminFlowComputeDTO).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect(isPermanentTokenSvcError(err)).toBe(false);
  });

  it('maps a 5xx to a retryable BadGatewayException', async () => {
    nock(baseUrl).post('/v1/admin/flow-compute').reply(503, { message: 'down' });
    const err = await svc.recordFlowComputeAdmin(flowComputeBody() as unknown as PostAdminFlowComputeDTO).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(isPermanentTokenSvcError(err)).toBe(false);
  });
});
