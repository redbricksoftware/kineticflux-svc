import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { TokenWebhookSignatureGuard, WEBHOOK_KIND_KEY, WebhookKind } from './token-webhook-signature.guard';
import { Repository } from 'typeorm';
import { TokenWebhookConfig } from '../entities/token-webhook-config.entity';
import { createHmac } from 'node:crypto';

const ALERT_SECRET = 'aaa111';
const BILLING_SECRET = 'bbb222';
const BODY = '{"orgId":"org-1"}';

function sign(secret: string, body: string): string {
  return 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
}

function makeConfig(): TokenWebhookConfig {
  return {
    organizationId: 'org-1',
    tokenSvcOrgId: null,
    alertWebhookSecret: ALERT_SECRET,
    billingWebhookSecret: BILLING_SECRET,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as TokenWebhookConfig;
}

function makeContext(orgId: string, signature: string, _kind: WebhookKind): ExecutionContext {
  const req = {
    params: { orgId },
    headers: { 'x-token-signature': signature },
    rawBody: Buffer.from(BODY, 'utf8'),
  };
  return {
    switchToHttp: () => ({ getRequest: () => req }),
    getHandler: () => ({}),
    getClass: () => ({}),
  } as unknown as ExecutionContext;
}

describe('TokenWebhookSignatureGuard', () => {
  let guard: TokenWebhookSignatureGuard;
  let readRepo: jest.Mocked<Pick<Repository<TokenWebhookConfig>, 'findOne'>>;
  let reflector: jest.Mocked<Pick<Reflector, 'get'>>;

  beforeEach(() => {
    readRepo = { findOne: jest.fn() };
    reflector = { get: jest.fn() };
    guard = new TokenWebhookSignatureGuard(
      readRepo as unknown as Repository<TokenWebhookConfig>,
      reflector as unknown as Reflector,
    );
  });

  it('passes for a valid alert signature', async () => {
    reflector.get.mockReturnValue('alert' as WebhookKind);
    readRepo.findOne.mockResolvedValue(makeConfig());
    const ctx = makeContext('org-1', sign(ALERT_SECRET, BODY), 'alert');
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });

  it('passes for a valid billing signature', async () => {
    reflector.get.mockReturnValue('billing' as WebhookKind);
    readRepo.findOne.mockResolvedValue(makeConfig());
    const ctx = makeContext('org-1', sign(BILLING_SECRET, BODY), 'billing');
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });

  it('throws UnauthorizedException when no config row exists', async () => {
    reflector.get.mockReturnValue('alert' as WebhookKind);
    readRepo.findOne.mockResolvedValue(null);
    const ctx = makeContext('org-1', sign(ALERT_SECRET, BODY), 'alert');
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  it('throws UnauthorizedException when the signature is wrong', async () => {
    reflector.get.mockReturnValue('alert' as WebhookKind);
    readRepo.findOne.mockResolvedValue(makeConfig());
    const ctx = makeContext('org-1', 'sha256=badbadbadhex', 'alert');
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  it('throws UnauthorizedException when rawBody is absent', async () => {
    reflector.get.mockReturnValue('alert' as WebhookKind);
    readRepo.findOne.mockResolvedValue(makeConfig());
    const req = {
      params: { orgId: 'org-1' },
      headers: { 'x-token-signature': sign(ALERT_SECRET, BODY) },
      // rawBody intentionally omitted
    };
    const ctx = {
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => ({}),
      getClass: () => ({}),
    } as unknown as ExecutionContext;
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });
});
