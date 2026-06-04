import { BadRequestException, ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { TokenWebhookSignatureGuard, type WebhookKind } from './token-webhook-signature.guard.js';
import { Repository } from 'typeorm';
import { TokenWebhookConfig } from '../entities/token-webhook-config.entity.js';
import { createHmac } from 'node:crypto';

const ALERT_SECRET = 'aaa111';
const BILLING_SECRET = 'bbb222';
const ORG_UUID = '11111111-1111-1111-1111-111111111111';
const BODY = `{"orgId":"${ORG_UUID}"}`;

function sign(secret: string, body: string): string {
  return 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
}

function makeConfig(): TokenWebhookConfig {
  return {
    organizationId: ORG_UUID,
    tokenSvcOrgId: null,
    alertWebhookSecret: ALERT_SECRET,
    billingWebhookSecret: BILLING_SECRET,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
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
    guard = new TokenWebhookSignatureGuard(readRepo as unknown as Repository<TokenWebhookConfig>, reflector as unknown as Reflector);
  });

  it('passes for a valid alert signature', async () => {
    reflector.get.mockReturnValue('alert');
    readRepo.findOne.mockResolvedValue(makeConfig());
    const ctx = makeContext(ORG_UUID, sign(ALERT_SECRET, BODY), 'alert');
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });

  it('passes for a valid billing signature', async () => {
    reflector.get.mockReturnValue('billing');
    readRepo.findOne.mockResolvedValue(makeConfig());
    const ctx = makeContext(ORG_UUID, sign(BILLING_SECRET, BODY), 'billing');
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });

  it('throws UnauthorizedException when no config row exists', async () => {
    reflector.get.mockReturnValue('alert');
    readRepo.findOne.mockResolvedValue(null);
    const ctx = makeContext(ORG_UUID, sign(ALERT_SECRET, BODY), 'alert');
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  it('throws UnauthorizedException when the signature is wrong', async () => {
    reflector.get.mockReturnValue('alert');
    readRepo.findOne.mockResolvedValue(makeConfig());
    const ctx = makeContext(ORG_UUID, 'sha256=badbadbadhex', 'alert');
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  it('throws UnauthorizedException when rawBody is absent', async () => {
    reflector.get.mockReturnValue('alert');
    readRepo.findOne.mockResolvedValue(makeConfig());
    const req = {
      params: { orgId: ORG_UUID },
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

  // ─── UUID validation (W16 PATTERN-QUERYVALIDATE) ─────────────────────────────

  it('throws BadRequestException when orgId is not a UUID', async () => {
    reflector.get.mockReturnValue('alert');
    const req = {
      params: { orgId: 'not-a-uuid' },
      headers: { 'x-token-signature': sign(ALERT_SECRET, BODY) },
      rawBody: Buffer.from(BODY, 'utf8'),
    };
    const ctx = {
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => ({}),
      getClass: () => ({}),
    } as unknown as ExecutionContext;
    await expect(guard.canActivate(ctx)).rejects.toThrow(BadRequestException);
    // DB lookup must NOT be called for a malformed orgId.
    expect(readRepo.findOne).not.toHaveBeenCalled();
  });

  it('throws BadRequestException when orgId is missing entirely', async () => {
    reflector.get.mockReturnValue('billing');
    const req = {
      params: { orgId: undefined as unknown as string },
      headers: { 'x-token-signature': sign(BILLING_SECRET, BODY) },
      rawBody: Buffer.from(BODY, 'utf8'),
    };
    const ctx = {
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => ({}),
      getClass: () => ({}),
    } as unknown as ExecutionContext;
    await expect(guard.canActivate(ctx)).rejects.toThrow(BadRequestException);
  });
});
