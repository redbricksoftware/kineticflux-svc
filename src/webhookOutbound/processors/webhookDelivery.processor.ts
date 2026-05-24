import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { WebhookDelivery, WebhookDeliveryResultENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { Job } from 'bullmq';
import { WebhookDeliveryJobData } from '../services/webhookOutboundDispatcher.service';

const TIMEOUT_MS = 10_000;
const RESPONSE_BODY_CAP = 1024;

/**
 * BullMQ processor for the `webhooks-delivery` queue.
 *
 * Performs the actual outbound HTTP POST, records the delivery in the
 * `webhook_deliveries` table (direction='outbound'), and throws on failure
 * so BullMQ retries with exponential backoff.
 *
 * SSRF protection (prod-only): rejects loopback/RFC-1918/metadata hostnames.
 */
@Processor('webhooks-delivery')
@Injectable()
export class WebhookDeliveryProcessor extends WorkerHost {
  private readonly log = new Logger(WebhookDeliveryProcessor.name);

  constructor(
    @InjectRepository(WebhookDelivery)
    private readonly deliveryRepo: Repository<WebhookDelivery>,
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

    if (webhookSecretRefId) {
      // TODO: resolve secret from Vault via SecretRef service and compute HMAC
      // X-KF-Signature: sha256={hmac}
    }

    // SECURITY (§9.4): SSRF blocklist — reject loopback/RFC-1918/metadata IPs in production
    if (process.env.NODE_ENV === 'production') {
      const parsed = new URL(webhookUrl);
      const blocked = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|localhost|::1|\[::1\])/i;
      if (blocked.test(parsed.hostname)) {
        this.log.warn(`webhook SSRF blocked: ${parsed.hostname}`);
        throw new Error(`Webhook URL hostname blocked: ${parsed.hostname}`);
      }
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

      const responseBody = await resp.text().then((t) => t.slice(0, RESPONSE_BODY_CAP)).catch(() => '');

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
          sigHeader: null,
          errorMessage: resp.ok ? null : responseBody,
          direction: 'outbound',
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
}
