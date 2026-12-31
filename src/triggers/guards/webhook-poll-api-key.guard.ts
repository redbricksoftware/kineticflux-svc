import { CanActivate, ExecutionContext, Injectable, InternalServerErrorException, Logger, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { Request } from 'express';
import { constantTimeStringEqual } from '@kineticflux/shared-dto/crypto';
import { SecretRef, Trigger } from '@kineticflux/shared-dto';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';

/** Request augmented by this guard with the resolved trigger + org id. */
interface PollingRequest extends Request {
  trigger?: Trigger;
  organizationId?: string;
}

/**
 * Authenticates polling GETs against /webhooks/:flowId/:triggerId/runs/:flowRunId.
 *
 * SECURITY MODEL — dedicated polling key (not the inbound signing secret):
 * Each webhook trigger holds TWO secrets: an inbound signing secret (used by
 * POST .../webhooks/:flowId/:triggerId to authenticate the *upstream caller*
 * that sends the webhook body) and a polling API key (used here, by the
 * downstream caller that polls run status). They are independent SecretRef
 * rows backed by independent Vault entries; rotating one does not affect the
 * other.
 *
 * This split limits blast radius. If the polling key leaks (e.g. into proxy
 * access logs, which capture `X-Api-Key` headers by default on most
 * deployments), an attacker can read run status for that trigger but
 * CANNOT forge inbound webhook deliveries — those still require the signing
 * secret, which is never sent on the wire as a plaintext header (HMAC
 * strategy) or is sent only on inbound POST calls (API_KEY strategy).
 *
 * Operators rotate the polling key independently via
 *   PATCH /organizations/:orgId/flows/:flowId/triggers/by-vertex/:vertexId/rotate
 *   Body: { "target": "polling" }
 * The canvas exposes this as a separate "Rotate" button on the polling-key
 * reveal block in the webhook node UI.
 *
 * The header read is fixed to `X-Api-Key` regardless of the trigger's
 * `webhookConfig.signatureHeader` (which configures the *inbound* header).
 * That keeps the polling contract uniform across signature strategies.
 *
 * History: this guard previously authenticated against the inbound signing
 * secret. That model leaked HMAC signing material into access logs at the
 * proxy / LB tier. The 2026-05-12 trigger-polling-api-key spec replaced it
 * with the dedicated-key model documented here.
 */
@Injectable()
export class WebhookPollApiKeyGuard implements CanActivate {
  private readonly logger = new Logger(WebhookPollApiKeyGuard.name);

  constructor(
    @InjectRepository(Trigger, 'read') private readonly triggers: Repository<Trigger>,
    @InjectRepository(SecretRef, 'read') private readonly secretRefs: Repository<SecretRef>,
    private readonly secretRefService: SecretRefService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<PollingRequest>();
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
    const trigger = await this.triggers.findOne({ where: { triggerId, flowId }, relations: { organization: true } });
    // The join finds no deleted organization. (svc-973-05)
    if (!trigger?.organization) throw new NotFoundException({ error: 'not_found' });

    if (!trigger.pollingSecretRefId) {
      throw new UnauthorizedException({ error: 'polling_not_enabled' });
    }

    const ref = await this.secretRefs.findOne({
      where: { secretRefId: trigger.pollingSecretRefId, organizationId: trigger.organizationId },
    });
    if (!ref) {
      throw new UnauthorizedException({ error: 'polling_not_enabled' });
    }

    // Phase-aware resolve: handles Phase 1 (plaintext) and Phase 2
    // (Transit-wrapped DEK + AES-GCM) so Phase-2 orgs' polling API keys are
    // not returned as raw ciphertext (XC-secrets-F1).
    let expected: string;
    try {
      expected = await this.secretRefService.resolve(trigger.organizationId, ref.secretRefId, 'webhook-poll-guard');
    } catch (err) {
      this.logger.error(`Vault resolve failed for polling auth (trigger=${triggerId}): ${(err as Error).message}`);
      throw new InternalServerErrorException({ error: 'secret_resolve_failed' });
    }

    // Always read X-Api-Key — polling header is fixed, independent of the
    // trigger's webhookConfig.signatureHeader (which is the *inbound* header).
    const headers = req.headers ?? {};
    const provided = typeof headers['x-api-key'] === 'string' ? headers['x-api-key'] : '';
    if (!provided) throw new UnauthorizedException({ error: 'missing_api_key' });
    if (!constantTimeStringEqual(expected, provided)) {
      throw new UnauthorizedException({ error: 'invalid_api_key' });
    }

    req.trigger = trigger;
    req.organizationId = trigger.organizationId;
    return true;
  }
}
