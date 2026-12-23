import { CanActivate, ExecutionContext, Injectable, Logger, SetMetadata, BadRequestException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { TokenWebhookConfig } from '../entities/token-webhook-config.entity.js';
import { verifyTimestampedWebhook, verifyWebhookSignature } from '../services/token-webhook-verifier.js';

/** Metadata key set by the controller to tell the guard which secret to use. */
export const WEBHOOK_KIND_KEY = 'tokenWebhookKind';

/** Decorator that marks a route as an alert webhook receiver. */
export const WebhookKindAlert = () => SetMetadata(WEBHOOK_KIND_KEY, 'alert');

/** Decorator that marks a route as a billing webhook receiver. */
export const WebhookKindBilling = () => SetMetadata(WEBHOOK_KIND_KEY, 'billing');

export type WebhookKind = 'alert' | 'billing';

/** Set to `true` once every token-svc signs the time as well: requests without it are refused then. */
export const TOKEN_WEBHOOK_REQUIRE_V2_ENV = 'TOKEN_SVC_WEBHOOK_REQUIRE_V2';

export interface TokenWebhookRequest {
  params: { orgId: string };
  headers: Record<string, string | string[] | undefined>;
  rawBody?: Buffer;
  /** Id of the event, the same when token-svc repeats a request. Only set when it was signed. */
  tokenWebhookEventId?: string;
}

/**
 * Guards `/webhooks/token-svc/:orgId/alert` and
 * `/webhooks/token-svc/:orgId/billing`.
 *
 * Loads the per-org `TokenWebhookConfig` row from the read replica, picks the
 * correct HMAC secret based on the `WebhookKind` metadata, and performs a
 * constant-time HMAC-SHA256 comparison.
 *
 * Two forms are accepted. `X-KF-Signature-V2` covers the time and an event id: an old
 * request is refused here, and the handlers recognise a repeated one by
 * `tokenWebhookEventId`. `X-KF-Signature` covers the body alone and is good for ever;
 * it is refused with `TOKEN_SVC_WEBHOOK_REQUIRE_V2=true`. A request with any header of
 * the new form is judged by the new form only.
 *
 * NO JWT auth is involved. Authentication is purely the HMAC signature.
 * The raw body must be available as `req.rawBody: Buffer` — main.ts captures
 * it globally via the express.json verify hook.
 */
@Injectable()
export class TokenWebhookSignatureGuard implements CanActivate {
  private readonly log = new Logger(TokenWebhookSignatureGuard.name);

  constructor(
    @InjectRepository(TokenWebhookConfig, 'read')
    private readonly configReadRepo: Repository<TokenWebhookConfig>,
    private readonly reflector: Reflector,
    // svc-20-F3: resolve webhook secrets from Vault rather than plaintext columns.
    private readonly secretRefService: SecretRefService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<TokenWebhookRequest>();

    const kind = this.reflector.get<WebhookKind>(WEBHOOK_KIND_KEY, context.getHandler());
    const orgId = req.params.orgId;

    // W16 (PATTERN-QUERYVALIDATE): validate orgId is a UUID before the DB lookup so
    // malformed :orgId values fail fast with 400 rather than executing a query that
    // will return no rows and produce a 401 (leaking the presence of the endpoint).
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orgId ?? '')) {
      throw new BadRequestException('orgId must be a UUID');
    }

    const header = (name: string): string => {
      const value = req.headers[name];
      return (Array.isArray(value) ? value[0] : value) ?? '';
    };
    const v2 = { timestamp: header('x-kf-timestamp'), eventId: header('x-kf-event-id'), signature: header('x-kf-signature-v2') };
    const isV2 = Object.values(v2).some(Boolean);
    if (!isV2 && process.env[TOKEN_WEBHOOK_REQUIRE_V2_ENV] === 'true') {
      this.log.warn(`TokenWebhookSignatureGuard: no signed time for org=${orgId} kind=${kind}; reject`);
      throw new UnauthorizedException('Invalid webhook signature');
    }

    if (!req.rawBody) {
      this.log.warn(`TokenWebhookSignatureGuard: rawBody absent for org=${orgId}; reject`);
      throw new UnauthorizedException('Webhook body unavailable');
    }

    const config = await this.configReadRepo.findOne({ where: { organizationId: orgId } });
    if (!config) {
      this.log.warn(`TokenWebhookSignatureGuard: no config for org=${orgId}; reject`);
      throw new UnauthorizedException('Unknown organization');
    }

    // svc-20-F3 + 1780235888000: plaintext columns dropped; secrets MUST be
    // resolved via Vault.  Fail closed if the secretRefId is absent — this
    // covers a row from a partially-failed provisioning run.
    const secretRefId = kind === 'alert' ? config.alertWebhookSecretRefId : config.billingWebhookSecretRefId;

    if (!secretRefId) {
      this.log.warn(`TokenWebhookSignatureGuard: no secretRefId for org=${orgId} kind=${kind}; reject`);
      throw new UnauthorizedException('Webhook secret unavailable');
    }

    const secret = await this.secretRefService.resolve(orgId, secretRefId, 'token-webhook-guard');

    const rawBodyStr = req.rawBody.toString('utf8');
    const result = isV2 ? verifyTimestampedWebhook(secret, rawBodyStr, v2) : verifyWebhookSignature(secret, rawBodyStr, header('x-kf-signature')) ? 'valid' : 'invalid';

    if (result !== 'valid') {
      this.log.warn(`TokenWebhookSignatureGuard: ${result} signature for org=${orgId} kind=${kind}`);
      throw new UnauthorizedException('Invalid webhook signature');
    }
    if (isV2) req.tokenWebhookEventId = v2.eventId;
    else this.log.log(`TokenWebhookSignatureGuard: signature without a time for org=${orgId} kind=${kind}`);

    return true;
  }
}
