import { CanActivate, ExecutionContext, Injectable, Logger, SetMetadata, BadRequestException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { TokenWebhookConfig } from '../entities/token-webhook-config.entity.js';
import { verifyWebhookSignature } from '../services/token-webhook-verifier.js';

/** Metadata key set by the controller to tell the guard which secret to use. */
export const WEBHOOK_KIND_KEY = 'tokenWebhookKind';

/** Decorator that marks a route as an alert webhook receiver. */
export const WebhookKindAlert = () => SetMetadata(WEBHOOK_KIND_KEY, 'alert');

/** Decorator that marks a route as a billing webhook receiver. */
export const WebhookKindBilling = () => SetMetadata(WEBHOOK_KIND_KEY, 'billing');

export type WebhookKind = 'alert' | 'billing';

/**
 * Guards `/webhooks/token-svc/:orgId/alert` and
 * `/webhooks/token-svc/:orgId/billing`.
 *
 * Loads the per-org `TokenWebhookConfig` row from the read replica, picks the
 * correct HMAC secret based on the `WebhookKind` metadata, and performs a
 * constant-time HMAC-SHA256 comparison against the `X-Token-Signature` header.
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
    const req = context.switchToHttp().getRequest<{
      params: { orgId: string };
      headers: Record<string, string | string[] | undefined>;
      rawBody?: Buffer;
    }>();

    const kind = this.reflector.get<WebhookKind>(WEBHOOK_KIND_KEY, context.getHandler());
    const orgId = req.params.orgId;

    // W16 (PATTERN-QUERYVALIDATE): validate orgId is a UUID before the DB lookup so
    // malformed :orgId values fail fast with 400 rather than executing a query that
    // will return no rows and produce a 401 (leaking the presence of the endpoint).
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orgId ?? '')) {
      throw new BadRequestException('orgId must be a UUID');
    }

    const signatureHeader = req.headers['x-token-signature'];
    const signature = Array.isArray(signatureHeader) ? signatureHeader[0] : (signatureHeader ?? '');

    if (!req.rawBody) {
      this.log.warn(`TokenWebhookSignatureGuard: rawBody absent for org=${orgId}; reject`);
      throw new UnauthorizedException('Webhook body unavailable');
    }

    const config = await this.configReadRepo.findOne({ where: { organizationId: orgId } });
    if (!config) {
      this.log.warn(`TokenWebhookSignatureGuard: no config for org=${orgId}; reject`);
      throw new UnauthorizedException('Unknown organization');
    }

    // svc-20-F3: resolve the webhook HMAC secret from Vault (preferred) or
    // fall back to the legacy plaintext column for rows predating migration
    // 1780235887000.  Fail closed if neither path can produce a non-empty secret.
    const secretRefId = kind === 'alert' ? config.alertWebhookSecretRefId : config.billingWebhookSecretRefId;
    const legacyPlaintext = kind === 'alert' ? config.alertWebhookSecret : config.billingWebhookSecret;

    let secret: string;
    if (secretRefId) {
      secret = await this.secretRefService.resolve(orgId, secretRefId, 'token-webhook-guard');
    } else if (legacyPlaintext) {
      secret = legacyPlaintext;
    } else {
      this.log.warn(`TokenWebhookSignatureGuard: no secret available for org=${orgId} kind=${kind}; reject`);
      throw new UnauthorizedException('Webhook secret unavailable');
    }

    const rawBodyStr = req.rawBody.toString('utf8');
    const valid = verifyWebhookSignature(secret, rawBodyStr, signature);

    if (!valid) {
      this.log.warn(`TokenWebhookSignatureGuard: invalid signature for org=${orgId} kind=${kind}`);
      throw new UnauthorizedException('Invalid webhook signature');
    }

    return true;
  }
}
