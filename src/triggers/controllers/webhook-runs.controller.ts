import { Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Req, Res, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse, ApiNotFoundResponse, ApiTooManyRequestsResponse, ApiInternalServerErrorResponse } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { RunStatusENUM, WebhookRunStatusResponseDTO } from '@kineticflux/shared-dto';
import { WebhookPollIpRateLimitGuard } from '../guards/webhook-poll-ip-rate-limit.guard.js';
import { WebhookPollApiKeyGuard } from '../guards/webhook-poll-api-key.guard.js';
import { WebhookPollRateLimitGuard } from '../guards/webhook-poll-rate-limit.guard.js';
import { WebhookRunsService } from '../services/webhook-runs.service.js';
import { Public } from '../../auth/decorators/public.decorator.js';

interface AuthedPollRequest extends Request {
  organizationId?: string;
}

const TERMINAL_STATUSES: ReadonlySet<RunStatusENUM> = new Set([RunStatusENUM.SUCCEEDED, RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED]);

/**
 * Run-status polling for webhook callers. Caller authenticates with the same
 * `X-Api-Key` they use on POST `/webhooks/:flowId/:triggerId` (the trigger's
 * signing secret value). The guard runs FIRST (so unauthenticated requests
 * cannot burn the rate-limit budget), then the rate limiter.
 *
 * Always returns 200; clients branch on the JSON `status` field. Non-terminal
 * responses carry `Retry-After: 2`. Every response carries `Cache-Control:
 * no-store` because the body may contain run output.
 */
@ApiTags('Webhooks')
@Controller('webhooks')
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
export class WebhookRunsController {
  constructor(private readonly runs: WebhookRunsService) {}

  @Get(':flowId/:triggerId/runs/:flowRunId')
  // SECURITY (svc-35-F4): WebhookPollIpRateLimitGuard runs FIRST (fail-closed)
  // to cap unauthenticated amplification before WebhookPollApiKeyGuard does its
  // DB/Vault work. WebhookPollRateLimitGuard runs LAST (fail-open, post-auth).
  @UseGuards(WebhookPollIpRateLimitGuard, WebhookPollApiKeyGuard, WebhookPollRateLimitGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Poll run status (public, X-Api-Key authed)',
    description: [
      "**Public route — no JWT auth.** Authenticates with `X-Api-Key` equal to the trigger's signing-secret value (the same secret used on inbound POST).",
      '',
      'Always returns 200; branch on the JSON `status` field. Terminal statuses populate `result` (on SUCCEEDED) or `error` (on FAILED/TIMED_OUT/CANCELLED).',
      '',
      'Tightly scoped: the response 404s unless the API key authenticates the trigger named in the URL AND the run belongs to (flowId, triggerId, organizationId).',
      '',
      'Default cap is 120 polls/min/trigger; exceeding it returns 429.',
    ].join('\n'),
  })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid' })
  @ApiParam({ name: 'triggerId', type: String, format: 'uuid' })
  @ApiParam({ name: 'flowRunId', type: String, format: 'uuid' })
  @ApiHeader({
    name: 'X-Api-Key',
    required: true,
    description: 'Trigger signing-secret value, constant-time compared against the vault plaintext.',
    schema: { type: 'string', example: '5df495f9fbd1afd9e17b720bd674051cf833b441c15e4db380f8837b19dcd2c7' },
  })
  @ApiOkResponse({
    description: 'Current run status. Inspect the JSON `status` field; terminal values populate `result` or `error`.',
    type: WebhookRunStatusResponseDTO,
  })
  @ApiUnauthorizedResponse({ description: 'X-Api-Key missing or invalid; or polling not enabled (no signing secret).' })
  @ApiNotFoundResponse({ description: 'Trigger not found, or the run does not belong to (flowId, triggerId, organizationId). The same response is returned for cross-trigger / cross-flow / cross-org attempts to avoid disclosing run existence.' })
  @ApiTooManyRequestsResponse({ description: 'Per-trigger polling rate limit exceeded.' })
  @ApiInternalServerErrorResponse({ description: 'Vault read failed while resolving the trigger secret.' })
  async getRunStatus(
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Param('triggerId', ParseUUIDPipe) triggerId: string,
    @Param('flowRunId', ParseUUIDPipe) flowRunId: string,
    @Req() req: AuthedPollRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WebhookRunStatusResponseDTO> {
    // organizationId was attached by WebhookPollApiKeyGuard.
    const organizationId = req.organizationId as string;
    const dto = await this.runs.getRunStatus({ flowRunId, organizationId, flowId, triggerId });
    res.setHeader('Cache-Control', 'no-store');
    if (!TERMINAL_STATUSES.has(dto.status)) {
      res.setHeader('Retry-After', '2');
    }
    return dto;
  }
}
