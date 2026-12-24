import { Controller, Get, Head, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiGoneResponse,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiPayloadTooLargeResponse,
  ApiQuery,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { RunStatusENUM } from '@kineticflux/shared-dto';
import { WebhookRateLimitGuard } from '../guards/webhook-rate-limit.guard.js';
import { WebhookIngressService, isWebhookChallengeResult, isWebhookIgnoredResult, isWebhookVendorAnswerResult } from '../services/webhookIngress.service.js';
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
 * Returns 202 on success — Phase 1 is async-only. The runner picks up the
 * FlowRun via BullMQ and executes asynchronously.
 *
 * ONE exception: a vendor endpoint-ownership challenge (Zoom
 * `endpoint.url_validation`, monday `create_webhook`) is answered with the
 * vendor's required status and body and enqueues no run. That branch is opened
 * only by a component declaring `challengeResponse`; see
 * `WebhookIngressService` for where it is consulted relative to signature
 * verification, which differs per vendor and is the security-relevant detail.
 */
@ApiTags('Webhooks')
@Controller('webhooks')
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
export class WebhooksController {
  constructor(private readonly ingress: WebhookIngressService) {}

  /**
   * Intercom asks so whether an address exists before it takes it (runner-083-05). Every pair of ids gets the
   * same answer, without a look at the trigger, so it says nothing about which ones exist. Before the GET
   * route: Express gives a HEAD request to the first of the two.
   */
  @Head(':flowId/:triggerId')
  @UseGuards(WebhookRateLimitGuard)
  @ApiOperation({ summary: 'Webhook reachability check (public)', description: 'An empty 200 for every pair of ids. It says that webhooks are received here, not that the trigger exists. No run is started and nothing is recorded.' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Owning flow id.' })
  @ApiParam({ name: 'triggerId', type: String, format: 'uuid', description: 'Trigger id.' })
  @ApiOkResponse({ description: 'Webhooks are received here. The body is empty.' })
  reachable(@Param('flowId', ParseUUIDPipe) _flowId: string, @Param('triggerId', ParseUUIDPipe) _triggerId: string): void {}

  /**
   * Vendor endpoint-VERIFICATION handshake (Meta's `hub.mode=subscribe`).
   *
   * Opt-in per trigger: the route exists for every (flowId, triggerId) pair,
   * but only a trigger whose component declares a verification responder can
   * ever be answered — every other one takes the same uniform 401 an unknown
   * trigger does. No path conflict with `webhook-runs.controller.ts`, which
   * owns the deeper `GET :flowId/:triggerId/runs/:flowRunId`.
   *
   * Unlike the POST arm this NEVER resolves a signing secret (see
   * `WebhookIngressService.verify` for why that is deliberate and not an
   * oversight).
   */
  @Get(':flowId/:triggerId')
  @UseGuards(WebhookRateLimitGuard)
  @ApiOperation({
    summary: 'Webhook endpoint verification (public, token-authed)',
    description: [
      '**Public route — no JWT auth.** Answers the GET ownership handshake some vendors require before they will create a webhook subscription (Meta: WhatsApp Cloud API, Messenger, Instagram).',
      '',
      'The vendor sends `hub.mode=subscribe`, `hub.verify_token` and `hub.challenge`. When the token matches the one stored on the trigger, the `hub.challenge` value is echoed back VERBATIM as `text/plain` — vendors compare the raw response bytes, so it is deliberately not JSON-encoded.',
      '',
      'Answering enqueues NO run and resolves NO signing secret: the verification token travels in a query string, so it is trigger config, never the Vault-held HMAC key that authenticates deliveries.',
      '',
      'Only a trigger whose component declares a verification responder can be answered. Everything else — unknown trigger, wrong flowId, deleted flow, unpublished trigger, disabled trigger, wrong or unconfigured token, malformed handshake — returns the same uniform 401 so an unauthenticated caller cannot tell those cases apart. Every outcome is recorded in `webhook_deliveries`.',
      '',
      'NOTE: the trigger must be PUBLISHED before the vendor can verify it — the publish gate applies here exactly as it does to deliveries.',
    ].join('\n'),
  })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Owning flow id.' })
  @ApiParam({ name: 'triggerId', type: String, format: 'uuid', description: 'Trigger id.' })
  @ApiQuery({ name: 'hub.mode', required: true, description: 'Must be `subscribe`.', schema: { type: 'string', example: 'subscribe' } })
  @ApiQuery({ name: 'hub.verify_token', required: true, description: 'The token configured on the trigger. Compared in constant time.', schema: { type: 'string' } })
  @ApiQuery({ name: 'hub.challenge', required: true, description: 'One-time nonce echoed back verbatim on success.', schema: { type: 'string', example: '1158201444' } })
  @ApiOkResponse({
    description: 'Verification succeeded — the `hub.challenge` value as a bare `text/plain` body. No run was enqueued.',
    schema: { type: 'string', example: '1158201444' },
  })
  @ApiUnauthorizedResponse({
    description: 'Uniform rejection covering every failure mode (no matching trigger, unpublished, disabled, no verification responder, token mismatch, malformed handshake). The delivery log distinguishes them for operators.',
  })
  async verify(@Param('flowId', ParseUUIDPipe) flowId: string, @Param('triggerId', ParseUUIDPipe) triggerId: string, @Query() query: Record<string, unknown>, @Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<string> {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers ?? {})) {
      if (typeof v === 'string') headers[k.toLowerCase()] = v;
      else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(', ');
    }
    // Express hands `?a=1&a=2` back as an array and `?a[b]=1` as an object. Only
    // string values are forwarded: a responder comparing a token must never be
    // handed a non-string it has to defend against, and neither shape is
    // something a vendor sends.
    const flatQuery: Record<string, string> = {};
    for (const [k, v] of Object.entries(query ?? {})) {
      if (typeof v === 'string') flatQuery[k] = v;
    }

    const result = await this.ingress.verify({
      flowId,
      triggerId,
      query: flatQuery,
      headers,
      sourceIp: req.ip ?? null,
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
    });

    res.status(result.verification.status);
    // The responder owns the media type: Meta reads the body as a bare string,
    // and Express would otherwise infer `text/html` for a string return. With
    // the global helmet `nosniff`, `text/plain` keeps the echoed bytes
    // non-renderable in a browser.
    res.type(result.verification.contentType);
    return result.verification.body;
  }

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
      'Returns 202 on success — execution is async; the resulting FlowRun is enqueued via BullMQ. Reject paths: 400 (malformed body / missing required headers), 401 (signature mismatch / replay window expired), 404 (no matching trigger row), 409 (a concurrent delivery of the same body is mid-enqueue — retry), 410 (trigger disabled). A body exceeding the per-trigger size cap gets a 413 when it is signed with the secret of the trigger. Anybody else gets the uniform 401, so that an oversize probe cannot enumerate live triggers. The delivery log records PAYLOAD_TOO_LARGE in both cases.',
      '',
      'A vendor endpoint-ownership challenge answers 200 with the vendor-specific body instead of the 202 envelope, and enqueues no run — see the 200 response below.',
      '',
      'A trigger of ADP answers `{"status":"success","timestamp":"YYYY-MM-DDTHH:MM:SSZ"}` instead, with 202, or with 200 when no run was enqueued: ADP sends an event again after any other body.',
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
  @ApiOkResponse({
    description: [
      'NO run was enqueued: the author of the trigger selected other event types (`{"status":"ignored"}`), or a vendor endpoint-ownership challenge was answered.',
      '',
      'The challenge is answered only for a trigger whose component declares `challengeResponse` (Zoom `endpoint.url_validation`, monday `create_webhook`) AND whose body matches that vendor’s challenge shape exactly. The body is the vendor-specific JSON the vendor’s verifier reads literally, e.g. `{"plainToken":"…","encryptedToken":"…"}` for Zoom or `{"challenge":"…"}` for monday.',
      '',
      'Zoom’s challenge is signature-verified like any other delivery before it is answered. monday sends its challenge unsigned (it is what bootstraps the subscription), so that branch runs before verification and echoes only a bounded, printable-ASCII `challenge` string.',
    ].join('\n'),
    schema: { type: 'object', additionalProperties: true },
  })
  @ApiBadRequestResponse({ description: 'Body missing/malformed, or required signature/timestamp headers absent.' })
  @ApiUnauthorizedResponse({
    description:
      'Signature did not verify, timestamp outside the configured replay window, no matching Trigger for the URL params, or a body exceeding the per-trigger `maxBodyBytes` cap that is not signed with its secret (uniform response by design — the delivery log distinguishes the cases, e.g. PAYLOAD_TOO_LARGE, for operators).',
  })
  @ApiForbiddenResponse({ description: 'Reserved for vendor-specific authorization failures.' })
  @ApiPayloadTooLargeResponse({ description: 'The body is signed with the secret of the trigger and exceeds its `maxBodyBytes` cap.' })
  @ApiGoneResponse({ description: 'Trigger row exists but is disabled (`enabled = false`).' })
  @ApiConflictResponse({
    description:
      'SVC-BUG-251: another delivery of this exact body (same `bodyHash`) holds the dedup claim for this trigger and is still being enqueued, so there is no run id to return yet. Retry — the retry receives the ordinary 202 carrying that run id. Never returned for a completed duplicate, which is answered 202 with the original run.',
  })
  async handle(
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Param('triggerId', ParseUUIDPipe) triggerId: string,
    @Req() req: RawBodyRequest,
    // `passthrough: true` keeps Nest's normal serialization for the 202 path
    // (see the challenge branch below for why the raw handle is needed at all).
    @Res({ passthrough: true }) res: Response,
  ): Promise<
    | string
    | object
    | {
        flowRunId: string;
        flowId: string;
        triggerId: string;
        organizationId: string;
        status: RunStatusENUM;
        enqueuedAt: string;
        links: { self: string; status: string };
      }
  > {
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

    const result = await this.ingress.ingress({
      flowId,
      triggerId,
      rawBody,
      headers,
      query,
      sourceIp: req.ip ?? null,
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
    });

    // Vendor endpoint-ownership challenge (Zoom `endpoint.url_validation`,
    // monday `create_webhook`): answer the responder's exact status and bytes
    // instead of the 202 envelope. The vendor's verifier reads the body
    // literally, so it is sent as an already-serialized string — re-wrapping it
    // in an object would re-encode it.
    //
    // `@HttpCode(202)` above is applied to the response BEFORE the handler runs
    // (Nest sets it up front and does NOT re-apply it afterwards for a
    // passthrough handler), so overriding the status here is what decides the
    // wire status. Every non-challenge path leaves it untouched, which is what
    // keeps the 202 envelope byte-identical for the other 16 webhook triggers.
    if (isWebhookChallengeResult(result)) {
      res.status(result.challenge.status);
      // Explicit JSON content type: Express would otherwise infer `text/html`
      // for a string body. Combined with the global helmet `nosniff`, that
      // keeps the echoed bytes non-renderable in a browser.
      res.type('application/json');
      return result.challenge.body;
    }
    if (isWebhookVendorAnswerResult(result)) {
      res.status(result.vendorAnswer.status);
      return result.vendorAnswer.body;
    }
    if (isWebhookIgnoredResult(result)) {
      res.status(HttpStatus.OK);
      return { status: 'ignored' };
    }

    return result;
  }
}
