import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { WebhookDelivery, WebhookDeliveryResultENUM, WebhookDirectionENUM } from '@kineticflux/shared-dto';
import { assertPublicUrlAsync, signWebhookBody } from '@kineticflux/shared-dto/network';
import { Repository } from 'typeorm';
import { Job, UnrecoverableError } from 'bullmq';
import { WebhookDeliveryJobData } from '../services/webhookOutboundDispatcher.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';

const TIMEOUT_MS = 10_000;
const RESPONSE_BODY_CAP = 1024;

/**
 * BullMQ processor for the `webhooks-delivery` queue.
 *
 * Performs the actual outbound HTTP POST, records the delivery in the
 * `webhook_deliveries` table (direction='outbound'), and throws on failure.
 *
 * Retry classification:
 *  - TRANSIENT failures (network error, non-2xx response) throw a plain `Error`
 *    so BullMQ retries with exponential backoff.
 *  - PERMANENT failures (SSRF-blocked URL, unresolvable/empty signing secret)
 *    throw `UnrecoverableError` so the job moves straight to failed — retrying
 *    can't succeed (the URL/secret won't change) and would only spam the
 *    delivery log with duplicate ERROR rows and delay the final FAILED state.
 *
 * Security:
 *  - SSRF: every outbound URL is validated with `assertPublicUrlAsync`, which
 *    resolves DNS and rejects loopback / RFC-1918 / link-local / metadata IPs
 *    (closing the DNS-rebinding hole the old prod-only string blocklist left).
 *  - HMAC: when the flow carries a `webhookSecretRefId`, the body is signed
 *    (`X-KF-Signature: sha256=<hex>`). A configured-but-unresolvable secret
 *    fails closed (records ERROR, throws) rather than sending unsigned.
 *
 * Receiver verification recipe: read the EXACT raw request body (do not
 * re-serialize JSON — whitespace differences break the HMAC), then call the
 * Foundation helper `verifyWebhookSignature(rawBody, req.headers['x-kf-signature'], secret)`
 * (constant-time compare; fails closed on empty/missing). The signature is
 * `signWebhookBody(rawBody, secret)` = `'sha256=' + hmacSha256Hex(rawBody, secret)`.
 */
@Processor('webhooks-delivery')
@Injectable()
export class WebhookDeliveryProcessor extends WorkerHost {
  private readonly log = new Logger(WebhookDeliveryProcessor.name);

  constructor(
    @InjectRepository(WebhookDelivery)
    private readonly deliveryRepo: Repository<WebhookDelivery>,
    private readonly secretRefService: SecretRefService,
  ) {
    super();
  }

  async process(job: Job<WebhookDeliveryJobData>): Promise<void> {
    const { deliveryId, webhookUrl, webhookSecretRefId, body, flowId, organizationId, flowRunId } = job.data;
    const rawBody = JSON.stringify(body);

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-KF-Delivery-Id': deliveryId,
      'X-KF-Event': 'run.terminal',
    };

    // HMAC signing — when a secret ref is configured, sign the body and fail
    // closed if the secret cannot be resolved (never deliver unsigned when a
    // signature was expected). Receivers verify with the same HMAC-SHA256 over
    // the exact raw body and a constant-time compare of the `sha256=<hex>` value.
    if (webhookSecretRefId) {
      let secret: string;
      try {
        secret = await this.secretRefService.resolve(organizationId, webhookSecretRefId);
      } catch (err) {
        // A configured-but-unresolvable signing secret is a permanent config
        // error (the ref won't start resolving on retry). Fail closed AND
        // non-retryable so we don't burn 5 attempts on a misconfiguration.
        await this.recordError(organizationId, flowId, flowRunId, `signing secret unresolvable: ${(err as Error).message}`);
        throw new UnrecoverableError(`Webhook signing secret ${webhookSecretRefId} unresolvable: ${(err as Error).message}`);
      }
      if (!secret) {
        await this.recordError(organizationId, flowId, flowRunId, 'signing secret resolved empty');
        throw new UnrecoverableError(`Webhook signing secret ${webhookSecretRefId} resolved empty`);
      }
      headers['X-KF-Signature'] = signWebhookBody(rawBody, secret);
    }

    // SSRF: resolve DNS and reject private / loopback / link-local / metadata
    // targets in every environment (closes the DNS-rebinding hole of the old
    // prod-only string blocklist). An SSRF block is a PERMANENT failure — the
    // URL won't change between retries — so throw UnrecoverableError to move the
    // job straight to failed instead of burning 5 backoff attempts (each of
    // which would log another identical ERROR delivery row). Transient network
    // / non-2xx failures below still throw a plain Error and keep retrying.
    try {
      await assertPublicUrlAsync(webhookUrl, 'webhookUrl');
    } catch (err) {
      this.log.warn(`webhook SSRF blocked: ${(err as Error).message}`);
      await this.recordError(organizationId, flowId, flowRunId, `SSRF blocked: ${(err as Error).message}`);
      throw new UnrecoverableError(`Webhook URL blocked by SSRF policy: ${(err as Error).message}`);
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

    try {
      const resp = await fetch(webhookUrl, {
        method: 'POST',
        headers,
        body: rawBody,
        signal: controller.signal,
      });

      const responseBody = await resp
        .text()
        .then((t) => t.slice(0, RESPONSE_BODY_CAP))
        .catch(() => '');

      await this.deliveryRepo.save(
        this.deliveryRepo.create({
          organizationId,
          triggerId: null,
          flowId,
          flowRunId,
          result: resp.ok ? WebhookDeliveryResultENUM.ACCEPTED : WebhookDeliveryResultENUM.ERROR,
          status: resp.status,
          latencyMs: null,
          sourceIp: null,
          userAgent: null,
          bodyHash: null,
          sigHeader: headers['X-KF-Signature'] ?? null,
          errorMessage: resp.ok ? null : responseBody,
          direction: WebhookDirectionENUM.OUTBOUND,
        }),
      );

      if (!resp.ok) {
        throw new Error(`Webhook returned ${resp.status}`);
      }
    } catch (err) {
      this.log.warn(`webhook delivery failed deliveryId=${deliveryId}: ${(err as Error).message}`);
      throw err; // BullMQ will retry
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Records a failed outbound delivery (direction='outbound', result=ERROR)
   * before the processor throws. Used for the fail-closed paths (signing-secret
   * unresolvable, SSRF blocked) so the failure is observable in webhook_deliveries
   * rather than only in worker logs.
   */
  private async recordError(organizationId: string, flowId: string, flowRunId: string, message: string): Promise<void> {
    await this.deliveryRepo
      .save(
        this.deliveryRepo.create({
          organizationId,
          triggerId: null,
          flowId,
          flowRunId,
          result: WebhookDeliveryResultENUM.ERROR,
          // 0 = never reached the wire (signing/SSRF rejected before fetch); the
          // `status` column is NOT NULL, so 0 is the sentinel for "no HTTP response".
          status: 0,
          latencyMs: null,
          sourceIp: null,
          userAgent: null,
          bodyHash: null,
          sigHeader: null,
          errorMessage: message.slice(0, RESPONSE_BODY_CAP),
          direction: WebhookDirectionENUM.OUTBOUND,
        }),
      )
      .catch((e) => this.log.error(`failed to record webhook delivery error: ${(e as Error).message}`));
  }
}
