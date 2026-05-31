import { Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import { randomUUID } from 'node:crypto';
import { ProServiceQuote } from '@kineticflux/shared-dto';
import { assertPublicUrlAsync, signWebhookBody } from '@kineticflux/shared-dto/network';

/** The subset of ProServiceQuote fields the webhook payload actually reads. */
type WebhookQuote = Pick<ProServiceQuote, 'id' | 'organizationId' | 'flowId' | 'requesterUserId' | 'estimatedMinutesLow' | 'estimatedMinutesHigh' | 'rateLowPerHour' | 'rateHighPerHour' | 'headlineSummary' | 'narrative' | 'conversationSummary'>;

interface BuildArgs {
  quote: WebhookQuote;
  orgName: string;
  requesterEmail: string | null;
  baseUrl: string;
}

interface DeliverArgs extends BuildArgs {
  webhookUrl: string;
  secret: string;
}

export interface DeliverResult {
  ok: boolean;
  statusCode?: number;
  detail?: string;
}

@Injectable()
export class WebhookService {
  private readonly logger = new Logger(WebhookService.name);

  buildPayload(args: BuildArgs) {
    const flowUrl = args.baseUrl && args.quote.flowId ? `${args.baseUrl}/flow/${args.quote.flowId}` : null;
    return {
      event: 'pro_service_quote.submitted',
      quoteId: args.quote.id,
      org: { id: args.quote.organizationId, name: args.orgName },
      flow: { id: args.quote.flowId, url: flowUrl },
      requester: { id: args.quote.requesterUserId, email: args.requesterEmail },
      estimate: {
        minutesLow: args.quote.estimatedMinutesLow,
        minutesHigh: args.quote.estimatedMinutesHigh,
        rateLowPerHour: args.quote.rateLowPerHour ? parseFloat(args.quote.rateLowPerHour) : null,
        rateHighPerHour: args.quote.rateHighPerHour ? parseFloat(args.quote.rateHighPerHour) : null,
        currency: 'USD',
      },
      headlineSummary: args.quote.headlineSummary,
      narrative: args.quote.narrative,
      conversationSummary: args.quote.conversationSummary,
    };
  }

  async deliver(args: DeliverArgs): Promise<DeliverResult> {
    const payload = this.buildPayload(args);
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-KineticFlux-Event': 'pro_service_quote.submitted',
      'X-KineticFlux-Delivery': randomUUID(),
      'X-KineticFlux-Timestamp': new Date().toISOString(),
      'X-KineticFlux-Signature': signWebhookBody(body, args.secret),
    };
    try {
      await assertPublicUrlAsync(args.webhookUrl, 'webhookUrl');
      const res = await axios.post(args.webhookUrl, body, { headers, timeout: 10000 });
      return { ok: true, statusCode: res.status };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const statusCode = axios.isAxiosError(err) ? err.response?.status : undefined;
      this.logger.warn(`pro_service_quote_webhook_delivery_failed quoteId=${args.quote.id} err=${message}`);
      return { ok: false, statusCode, detail: message };
    }
  }
}
