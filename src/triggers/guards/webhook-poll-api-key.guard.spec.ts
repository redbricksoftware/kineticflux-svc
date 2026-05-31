import { NotFoundException, UnauthorizedException, InternalServerErrorException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import type { Repository } from 'typeorm';
import type { Trigger, SecretRef } from '@kineticflux/shared-dto';
import { SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto';
import type { VaultClient } from '../../secretRefs/services/vault.client.js';
import { WebhookPollApiKeyGuard } from './webhook-poll-api-key.guard.js';

const FLOW_ID = '019e1711-ef2a-7935-9374-bb1d0389b913';
const TRIGGER_ID = '019e1c26-0259-7f5e-95ea-a9e0f60960bc';
const ORG_ID = '1c7ca961-89cc-4407-9945-a53d5cce15f4';
const SECRET = '5df495f9fbd1afd9e17b720bd674051cf833b441c15e4db380f8837b19dcd2c7';

// The request the guard reads from and writes organizationId/trigger onto.
interface GuardRequest {
  headers: Record<string, string>;
  params: { flowId?: string; triggerId?: string };
  organizationId?: string;
  trigger?: Partial<Trigger>;
}

function mockCtx(headers: Record<string, string>, params: { flowId?: string; triggerId?: string } = { flowId: FLOW_ID, triggerId: TRIGGER_ID }): ExecutionContext {
  const req: GuardRequest = { headers, params };
  return { switchToHttp: () => ({ getRequest: (): GuardRequest => req }) } as unknown as ExecutionContext;
}

function buildGuard({ trigger, secretRef, vaultValue, vaultThrows }: { trigger: Partial<Trigger> | null; secretRef?: Partial<SecretRef> | null; vaultValue?: string; vaultThrows?: Error }) {
  const triggers = { findOne: jest.fn().mockResolvedValue(trigger) } as unknown as Repository<Trigger>;
  const secretRefs = { findOne: jest.fn().mockResolvedValue(secretRef ?? null) } as unknown as Repository<SecretRef>;
  const vault = { read: jest.fn(vaultThrows ? () => Promise.reject(vaultThrows) : () => Promise.resolve(vaultValue ?? '')) };
  return { guard: new WebhookPollApiKeyGuard(triggers, secretRefs, vault as unknown as VaultClient), triggers, secretRefs, vault };
}

describe('WebhookPollApiKeyGuard', () => {
  it('passes when X-Api-Key matches the vault plaintext (polling ref)', async () => {
    const { guard, vault } = buildGuard({
      trigger: { triggerId: TRIGGER_ID, flowId: FLOW_ID, organizationId: ORG_ID, pollingSecretRefId: 'poll-ref-1', signingSecretRefId: 'sign-ref-1' },
      secretRef: { secretRefId: 'poll-ref-1', organizationId: ORG_ID, vaultPath: 'vault/path' },
      vaultValue: SECRET,
    });
    const ctx = mockCtx({ 'x-api-key': SECRET });
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(vault.read).toHaveBeenCalledWith(
      'vault/path',
      expect.objectContaining({
        organizationId: ORG_ID,
        actorType: SecretAccessActorTypeENUM.SYSTEM,
        actorId: 'webhook-poll',
        source: SecretAccessSourceENUM.SVC,
      }),
    );
    const req = ctx.switchToHttp().getRequest<GuardRequest>();
    expect(req.organizationId).toBe(ORG_ID);
    expect(req.trigger?.triggerId).toBe(TRIGGER_ID);
  });

  it('throws 404 not_found when trigger row is missing', async () => {
    const { guard } = buildGuard({ trigger: null });
    await expect(guard.canActivate(mockCtx({ 'x-api-key': SECRET }))).rejects.toBeInstanceOf(NotFoundException);
  });

  it('throws 404 not_found when path params are not strings', async () => {
    const { guard } = buildGuard({ trigger: null });
    const ctx = mockCtx({}, { flowId: undefined, triggerId: TRIGGER_ID });
    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('throws 401 polling_not_enabled when pollingSecretRefId is null', async () => {
    const { guard } = buildGuard({
      trigger: { triggerId: TRIGGER_ID, flowId: FLOW_ID, organizationId: ORG_ID, signingSecretRefId: 'sign-ref-1', pollingSecretRefId: null },
    });
    await expect(guard.canActivate(mockCtx({ 'x-api-key': SECRET }))).rejects.toMatchObject({
      response: { error: 'polling_not_enabled' },
    });
  });

  it('throws 401 polling_not_enabled when SecretRef row is missing', async () => {
    const { guard } = buildGuard({
      trigger: { triggerId: TRIGGER_ID, flowId: FLOW_ID, organizationId: ORG_ID, pollingSecretRefId: 'gone' },
      secretRef: null,
    });
    await expect(guard.canActivate(mockCtx({ 'x-api-key': SECRET }))).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('throws 500 secret_resolve_failed when vault read rejects', async () => {
    const { guard } = buildGuard({
      trigger: { triggerId: TRIGGER_ID, flowId: FLOW_ID, organizationId: ORG_ID, pollingSecretRefId: 'poll-ref-1' },
      secretRef: { secretRefId: 'poll-ref-1', organizationId: ORG_ID, vaultPath: 'vault/path' },
      vaultThrows: new Error('vault unreachable'),
    });
    await expect(guard.canActivate(mockCtx({ 'x-api-key': SECRET }))).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('throws 401 missing_api_key when X-Api-Key header is absent', async () => {
    const { guard } = buildGuard({
      trigger: { triggerId: TRIGGER_ID, flowId: FLOW_ID, organizationId: ORG_ID, pollingSecretRefId: 'poll-ref-1' },
      secretRef: { secretRefId: 'poll-ref-1', organizationId: ORG_ID, vaultPath: 'vault/path' },
      vaultValue: SECRET,
    });
    await expect(guard.canActivate(mockCtx({}))).rejects.toMatchObject({ response: { error: 'missing_api_key' } });
  });

  it('throws 401 invalid_api_key when X-Api-Key does not match', async () => {
    const { guard } = buildGuard({
      trigger: { triggerId: TRIGGER_ID, flowId: FLOW_ID, organizationId: ORG_ID, pollingSecretRefId: 'poll-ref-1' },
      secretRef: { secretRefId: 'poll-ref-1', organizationId: ORG_ID, vaultPath: 'vault/path' },
      vaultValue: SECRET,
    });
    await expect(guard.canActivate(mockCtx({ 'x-api-key': 'wrong' }))).rejects.toMatchObject({ response: { error: 'invalid_api_key' } });
  });

  it('ignores trigger.webhookConfig.signatureHeader and always reads X-Api-Key', async () => {
    // Trigger configured for HMAC inbound (signatureHeader = X-Kf-Signature).
    // The polling endpoint must NOT look at X-Kf-Signature — only X-Api-Key.
    const { guard } = buildGuard({
      trigger: {
        triggerId: TRIGGER_ID,
        flowId: FLOW_ID,
        organizationId: ORG_ID,
        pollingSecretRefId: 'poll-ref-1',
        config: { signatureHeader: 'X-Kf-Signature' },
      },
      secretRef: { secretRefId: 'poll-ref-1', organizationId: ORG_ID, vaultPath: 'vault/path' },
      vaultValue: SECRET,
    });
    await expect(guard.canActivate(mockCtx({ 'x-kf-signature': SECRET }))).rejects.toMatchObject({
      response: { error: 'missing_api_key' },
    });
    await expect(guard.canActivate(mockCtx({ 'x-api-key': SECRET }))).resolves.toBe(true);
  });

  it('SEV-M REGRESSION — rejects X-Api-Key equal to the SIGNING secret', async () => {
    const SIGNING = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const POLLING = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const { guard } = buildGuard({
      trigger: {
        triggerId: TRIGGER_ID,
        flowId: FLOW_ID,
        organizationId: ORG_ID,
        signingSecretRefId: 'sig-ref',
        pollingSecretRefId: 'poll-ref',
      },
      secretRef: { secretRefId: 'poll-ref', organizationId: ORG_ID, vaultPath: 'vault/polling' },
      vaultValue: POLLING, // vault returns the POLLING plaintext for poll-ref
    });
    // Caller still has only the signing secret — must fail.
    await expect(guard.canActivate(mockCtx({ 'x-api-key': SIGNING }))).rejects.toMatchObject({
      response: { error: 'invalid_api_key' },
    });
  });

  it('throws polling_not_enabled when pollingSecretRefId is null even if signing exists', async () => {
    const { guard } = buildGuard({
      trigger: {
        triggerId: TRIGGER_ID,
        flowId: FLOW_ID,
        organizationId: ORG_ID,
        signingSecretRefId: 'sig-ref',
        pollingSecretRefId: null,
      },
    });
    await expect(guard.canActivate(mockCtx({ 'x-api-key': 'anything' }))).rejects.toMatchObject({
      response: { error: 'polling_not_enabled' },
    });
  });
});
