import { BadRequestException, ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { TokenWebhookSignatureGuard, type WebhookKind } from './token-webhook-signature.guard.js';
import { Repository } from 'typeorm';
import { TokenWebhookConfig } from '../entities/token-webhook-config.entity.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { createHmac } from 'node:crypto';

const ALERT_SECRET = 'aaa111';
const BILLING_SECRET = 'bbb222';
const ALERT_REF_ID = 'aaaa0000-0000-0000-0000-000000000001';
const BILLING_REF_ID = 'bbbb0000-0000-0000-0000-000000000002';
const ORG_UUID = '11111111-1111-1111-1111-111111111111';
const BODY = `{"orgId":"${ORG_UUID}"}`;

function signedHeaders(secret: string): Record<string, string> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  return { 'x-tokensvc-timestamp': timestamp, 'x-tokensvc-event-id': 'event', 'x-tokensvc-signature-v2': 'sha256=' + createHmac('sha256', secret).update(`v2.${timestamp}.event.${BODY}`).digest('hex') };
}

/** Config row with vault-backed secretRefIds (the only valid shape post-1780235888000). */
function makeVaultConfig(): TokenWebhookConfig {
  return {
    organizationId: ORG_UUID,
    tokenSvcOrgId: null,
    alertWebhookSecretRefId: ALERT_REF_ID,
    billingWebhookSecretRefId: BILLING_REF_ID,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

/** Config row with null secretRefIds — simulates a partially-failed provisioning run. */
function makeMissingRefConfig(): TokenWebhookConfig {
  return {
    organizationId: ORG_UUID,
    tokenSvcOrgId: null,
    alertWebhookSecretRefId: null,
    billingWebhookSecretRefId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function makeSecretRefSvc(): jest.Mocked<Pick<SecretRefService, 'resolve'>> {
  const vaultMap: Record<string, string> = {
    [ALERT_REF_ID]: ALERT_SECRET,
    [BILLING_REF_ID]: BILLING_SECRET,
  };
  return {
    resolve: jest.fn(async (_orgId: string, refId: string, _ctx?: string) => {
      await Promise.resolve();
      const val = vaultMap[refId];
      if (!val) throw new Error(`no secret for refId ${refId}`);
      return val;
    }),
  };
}

function makeContext(orgId: string, headers: Record<string, string>, _kind: WebhookKind): ExecutionContext {
  const req = {
    params: { orgId },
    headers,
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
  let secretRefSvc: jest.Mocked<Pick<SecretRefService, 'resolve'>>;

  beforeEach(() => {
    readRepo = { findOne: jest.fn() };
    reflector = { get: jest.fn() };
    secretRefSvc = makeSecretRefSvc();
    guard = new TokenWebhookSignatureGuard(readRepo as unknown as Repository<TokenWebhookConfig>, reflector as unknown as Reflector, secretRefSvc as unknown as SecretRefService);
  });

  // ─── Vault-backed path (svc-20-F3) ───────────────────────────────────────────

  it('passes for a valid alert signature resolved from vault', async () => {
    reflector.get.mockReturnValue('alert');
    readRepo.findOne.mockResolvedValue(makeVaultConfig());
    const ctx = makeContext(ORG_UUID, signedHeaders(ALERT_SECRET), 'alert');
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(secretRefSvc.resolve).toHaveBeenCalledWith(ORG_UUID, ALERT_REF_ID, 'token-webhook-guard');
    // Taken from what was signed, for the controller.
    expect(ctx.switchToHttp().getRequest<{ tokenWebhookEventId?: string }>().tokenWebhookEventId).toBe('event');
  });

  it('passes for a valid billing signature resolved from vault', async () => {
    reflector.get.mockReturnValue('billing');
    readRepo.findOne.mockResolvedValue(makeVaultConfig());
    const ctx = makeContext(ORG_UUID, signedHeaders(BILLING_SECRET), 'billing');
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(secretRefSvc.resolve).toHaveBeenCalledWith(ORG_UUID, BILLING_REF_ID, 'token-webhook-guard');
  });

  // ─── Fail-closed: secretRefId missing (partially-failed provisioning) ────────

  it('throws UnauthorizedException when alert secretRefId is null (fail-closed, no plaintext path)', async () => {
    // Plaintext columns are dropped (migration 1780235888000). The guard MUST
    // reject immediately when the secretRefId is absent — no fallback exists.
    reflector.get.mockReturnValue('alert');
    readRepo.findOne.mockResolvedValue(makeMissingRefConfig());
    const ctx = makeContext(ORG_UUID, signedHeaders(ALERT_SECRET), 'alert');
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
    expect(secretRefSvc.resolve).not.toHaveBeenCalled();
  });

  it('throws UnauthorizedException when billing secretRefId is null (fail-closed)', async () => {
    reflector.get.mockReturnValue('billing');
    readRepo.findOne.mockResolvedValue(makeMissingRefConfig());
    const ctx = makeContext(ORG_UUID, signedHeaders(BILLING_SECRET), 'billing');
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
    expect(secretRefSvc.resolve).not.toHaveBeenCalled();
  });

  // ─── Existing error paths ─────────────────────────────────────────────────────

  it('throws UnauthorizedException when no config row exists', async () => {
    reflector.get.mockReturnValue('alert');
    readRepo.findOne.mockResolvedValue(null);
    const ctx = makeContext(ORG_UUID, signedHeaders(ALERT_SECRET), 'alert');
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  it('throws UnauthorizedException when the signature is wrong', async () => {
    reflector.get.mockReturnValue('alert');
    readRepo.findOne.mockResolvedValue(makeVaultConfig());
    const ctx = makeContext(ORG_UUID, { ...signedHeaders(ALERT_SECRET), 'x-tokensvc-signature-v2': 'sha256=badbadbadhex' }, 'alert');
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  it('throws UnauthorizedException when rawBody is absent', async () => {
    reflector.get.mockReturnValue('alert');
    readRepo.findOne.mockResolvedValue(makeVaultConfig());
    const req = {
      params: { orgId: ORG_UUID },
      headers: signedHeaders(ALERT_SECRET),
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
      headers: signedHeaders(ALERT_SECRET),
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
      headers: signedHeaders(BILLING_SECRET),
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
