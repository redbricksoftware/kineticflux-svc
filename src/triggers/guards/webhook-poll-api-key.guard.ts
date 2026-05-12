import { CanActivate, ExecutionContext, Injectable, InternalServerErrorException, Logger, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { constantTimeStringEqual } from '@kineticflux/runner';
import { SecretAccessActorTypeENUM, SecretAccessSourceENUM, SecretRef, Trigger } from '@kineticflux/shared-dto';
import { VaultClient } from '../../secretRefs/services/vault.client';

/**
 * Authenticates polling GETs against /webhooks/:flowId/:triggerId/runs/:flowRunId.
 *
 * SECURITY NOTE — reusing the inbound signing secret as a polling X-Api-Key:
 * For triggers whose inbound `signatureStrategy` is HMAC_SHA256 (or any HMAC
 * variant), the signing secret would normally never leave the caller — only an
 * HMAC of the request body crosses the wire. By accepting that same secret as
 * a literal `X-Api-Key` header on polling GETs, we cause it to appear in plain
 * header form on every poll. The trade-off was accepted deliberately because:
 *
 *   1. Polling has no body, so HMAC-over-body offers nothing to protect.
 *   2. The data returned by polling (status + final result envelope) is the
 *      same payload the caller already receives via their own downstream
 *      processing, so a leaked polling response is not strictly higher-impact
 *      than a leaked inbound webhook delivery.
 *   3. Adding a separate polling-only secret to the trigger config doubles
 *      the credential-management surface for operators with no security win
 *      while TLS is in force on every kineticflux deployment.
 *
 * Operators who need a stronger boundary (e.g. compliance environments where
 * the HMAC secret must never appear in proxy access logs) should track the
 * follow-up in the design spec §10 (`pollingApiKey` field on the trigger
 * config) rather than weakening this guard.
 *
 * The header read is fixed to `X-Api-Key` regardless of the trigger's
 * `webhookConfig.signatureHeader` (which configures the *inbound* header).
 * That keeps the polling contract uniform across signature strategies.
 */
@Injectable()
export class WebhookPollApiKeyGuard implements CanActivate {
  private readonly logger = new Logger(WebhookPollApiKeyGuard.name);

  constructor(
    @InjectRepository(Trigger, 'read') private readonly triggers: Repository<Trigger>,
    @InjectRepository(SecretRef, 'read') private readonly secretRefs: Repository<SecretRef>,
    private readonly vault: VaultClient,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req: any = ctx.switchToHttp().getRequest();
    const triggerId = req.params?.triggerId;
    const flowId = req.params?.flowId;
    if (typeof triggerId !== 'string' || typeof flowId !== 'string') {
      throw new NotFoundException({ error: 'not_found' });
    }

    // `triggers` is NOT in TENANT_SCOPED_TABLES, so the {triggerId, flowId}
    // lookup does not require an organizationId predicate (same pattern as
    // webhookIngress.service.ts:70). Cross-flow callers — a key for trigger T
    // on flow F1 trying to read T's record while claiming flow F2 — also 404
    // here, even though the trigger row exists, because flowId is part of the
    // where clause.
    const trigger = await this.triggers.findOne({ where: { triggerId, flowId } });
    if (!trigger) throw new NotFoundException({ error: 'not_found' });

    if (!trigger.signingSecretRefId) {
      throw new UnauthorizedException({ error: 'polling_not_enabled' });
    }

    const ref = await this.secretRefs.findOne({
      where: { secretRefId: trigger.signingSecretRefId, organizationId: trigger.organizationId },
    });
    if (!ref) {
      throw new UnauthorizedException({ error: 'polling_not_enabled' });
    }

    let expected: string;
    try {
      expected = await this.vault.read(ref.vaultPath, {
        organizationId: trigger.organizationId,
        secretRefId: ref.secretRefId,
        actorType: SecretAccessActorTypeENUM.SYSTEM,
        actorId: 'webhook-poll',
        source: SecretAccessSourceENUM.SVC,
      });
    } catch (err) {
      this.logger.error(`Vault resolve failed for polling auth (trigger=${triggerId}): ${(err as Error).message}`);
      throw new InternalServerErrorException({ error: 'secret_resolve_failed' });
    }

    // Always read X-Api-Key — polling header is fixed, independent of the
    // trigger's webhookConfig.signatureHeader (which is the *inbound* header).
    const headers = req.headers ?? {};
    const provided = typeof headers['x-api-key'] === 'string' ? (headers['x-api-key'] as string) : '';
    if (!provided) throw new UnauthorizedException({ error: 'missing_api_key' });
    if (!constantTimeStringEqual(expected, provided)) {
      throw new UnauthorizedException({ error: 'invalid_api_key' });
    }

    req.trigger = trigger;
    req.organizationId = trigger.organizationId;
    return true;
  }
}
