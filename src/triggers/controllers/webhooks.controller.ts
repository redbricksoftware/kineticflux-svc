import { Controller, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiAcceptedResponse, ApiBadRequestResponse, ApiBody, ApiConflictResponse, ApiForbiddenResponse, ApiGoneResponse, ApiHeader, ApiOperation, ApiParam, ApiPayloadTooLargeResponse, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import type { Request } from 'express';
import { RunStatusENUM } from '@kineticflux/shared-dto';
import { WebhookRateLimitGuard } from '../guards/webhook-rate-limit.guard.js';
import { WebhookIngressService } from '../services/webhookIngress.service.js';
import { Public } from '../../auth/decorators/public.decorator.js';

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
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
export class WebhooksController {
  constructor(private readonly ingress: WebhookIngressService) {}

  @Post(':flowId/:triggerId')
  // svc-flows-runs-4: WebhookRateLimitGuard runs BEFORE this handler, so both the
  // per-source-IP abuse cap (fail-closed) and the per-trigger functional cap
  // (fail-open) gate every request before any DB trigger lookup, published-version
  // graph scan, or the Vault read for `signingSecretRefId`. That ordering is what
  // bounds the unauthenticated pre-signature work a flood can force: a bad-signature
  // flood from one IP is 429'd at the IP cap before it ever reaches the Vault read.
  @UseGuards(WebhookRateLimitGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Webhook ingress (public, signature-authed)',
    description: [
      '**Public route — no JWT auth.** The HMAC/shared-secret signature on the request body is the only auth.',
      '',
      'The signature header name is configured per-Trigger (default `X-Kf-Signature`); the service reads the configured header and computes its expected value over the raw request body.',
      '',
      'For HMAC_SHA256 strategy, a timestamp header (default `X-Kf-Timestamp`) is required and must fall within the configured replay window (default 300s); the canonical signing string is `<timestamp>.<rawBody>`.',
      '',
      'The handler reads the raw body bytes (populated by the `express.json verify` callback in `main.ts`), computes the digest, and compares in constant time. Header keys are normalized to lowercase before lookup.',
      '',
      'Always returns 202 on success — execution is async; the resulting FlowRun is enqueued via BullMQ. Reject paths: 400 (malformed body / missing required headers), 401 (signature mismatch / replay window expired), 404 (no matching trigger row), 409 (a concurrent delivery of the same body is mid-enqueue — retry), 410 (trigger disabled), 413 (body exceeds the per-trigger size cap).',
      '',
      'Every hit is recorded in `webhook_deliveries` (accept or reject); only `bodyHash` is captured by default — the raw body is not persisted unless the trigger config sets `captureBody: true` (Phase 3 feature flag).',
    ].join('\n'),
  })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Owning flow id.' })
  @ApiParam({ name: 'triggerId', type: String, format: 'uuid', description: 'Trigger id.' })
  @ApiHeader({
    name: 'X-Kf-Signature',
    required: true,
    description: 'Signature value over the raw request body. Default header for HMAC_SHA256; vendor-specific configurations may use a different header name (e.g. `X-Adp-Signature` for ADP_SHARED_SECRET).',
    schema: { type: 'string', example: 'sha256=4f1a3b2c1d0e9f8a7b6c5d4e3f2a1b0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6' },
  })
  @ApiHeader({
    name: 'X-Kf-Timestamp',
    required: false,
    description: 'Request timestamp in seconds since epoch; required for HMAC_SHA256 strategy and used for replay-window enforcement. May be omitted when the trigger config disables timestamp validation.',
    schema: { type: 'string', example: '1717689600' },
  })
  @ApiBody({
    description: 'Raw request body. Treated as opaque bytes for signature verification; parsed as JSON only after the signature passes. Maximum size is configured per-trigger (default 1 MB).',
    schema: { type: 'object', additionalProperties: true },
  })
  @ApiAcceptedResponse({
    description: 'Signature verified; FlowRun enqueued for asynchronous execution.',
    schema: {
      type: 'object',
      properties: {
        flowRunId: { type: 'string', format: 'uuid' },
        flowId: { type: 'string', format: 'uuid' },
        triggerId: { type: 'string', format: 'uuid' },
        organizationId: { type: 'string', format: 'uuid' },
        status: { type: 'string', enum: ['QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'TIMED_OUT', 'CANCELLED'] },
        enqueuedAt: { type: 'string', format: 'date-time' },
        links: {
          type: 'object',
          properties: {
            self: { type: 'string', example: '/webhooks/<flowId>/<triggerId>/runs/<flowRunId>' },
            status: { type: 'string', example: '/webhooks/<flowId>/<triggerId>/runs/<flowRunId>' },
          },
          required: ['self', 'status'],
        },
      },
      required: ['flowRunId', 'flowId', 'triggerId', 'organizationId', 'status', 'enqueuedAt', 'links'],
    },
  })
  @ApiBadRequestResponse({ description: 'Body missing/malformed, or required signature/timestamp headers absent.' })
  @ApiUnauthorizedResponse({ description: 'Signature did not verify, timestamp outside the configured replay window, or no matching Trigger for the URL params (uniform response by design — the delivery log distinguishes the cases for operators).' })
  @ApiForbiddenResponse({ description: 'Reserved for vendor-specific authorization failures.' })
  @ApiGoneResponse({ description: 'Trigger row exists but is disabled (`enabled = false`).' })
  @ApiConflictResponse({
    description:
      'SVC-BUG-251: another delivery of this exact body (same `bodyHash`) holds the dedup claim for this trigger and is still being enqueued, so there is no run id to return yet. Retry — the retry receives the ordinary 202 carrying that run id. Never returned for a completed duplicate, which is answered 202 with the original run.',
  })
  @ApiPayloadTooLargeResponse({ description: 'Body exceeded the per-trigger `maxBodyBytes` cap.' })
  async handle(
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Param('triggerId', ParseUUIDPipe) triggerId: string,
    @Req() req: RawBodyRequest,
  ): Promise<{
    flowRunId: string;
    flowId: string;
    triggerId: string;
    organizationId: string;
    status: RunStatusENUM;
    enqueuedAt: string;
    links: { self: string; status: string };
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
      else if (Array.isArray(v)) query[k] = v.filter((item): item is string => typeof item === 'string').join(',');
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
