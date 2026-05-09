import {
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { WebhookIngressService } from '../services/webhookIngress.service';

interface RawBodyRequest extends Request {
  /** Populated by the express.json `verify` callback in main.ts. */
  rawBody?: Buffer;
}

/**
 * Public webhook ingress endpoint. UNAUTHENTICATED at the framework layer:
 * - No `AccessTokenGuard` (no JWT context)
 * - No `PermissionsRESTGuard` (no authenticated principal)
 * - No `:orgId` in the path (third-party SaaS callers do not know our orgId)
 *
 * The HMAC signature on the request body IS the auth, evaluated inside
 * `WebhookIngressService.ingress`. The synthesized "principal" is the
 * trigger's owning organization, used solely for downstream service calls
 * (run enqueue, audit log, event emit).
 *
 * Always returns 202 on success — Phase 1 is async-only. The runner picks up
 * the FlowRun via BullMQ and executes asynchronously.
 */
@ApiTags('Webhooks')
@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly ingress: WebhookIngressService) {}

  @Post(':flowId/:triggerId')
  @HttpCode(HttpStatus.ACCEPTED)
  async handle(
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Param('triggerId', ParseUUIDPipe) triggerId: string,
    @Req() req: RawBodyRequest,
  ): Promise<{
    flowRunId: string;
    flowId: string;
    triggerId: string;
    organizationId: string;
  }> {
    // Header-key normalization: Express delivers headers lowercased.
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers ?? {})) {
      if (typeof v === 'string') headers[k.toLowerCase()] = v;
      else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(', ');
    }
    const query: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.query ?? {})) {
      if (typeof v === 'string') query[k] = v;
      else if (Array.isArray(v)) query[k] = v.join(',');
    }
    const rawBody = req.rawBody ?? Buffer.alloc(0);

    return this.ingress.ingress({
      flowId,
      triggerId,
      rawBody,
      headers,
      query,
      sourceIp: req.ip ?? null,
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
    });
  }
}
