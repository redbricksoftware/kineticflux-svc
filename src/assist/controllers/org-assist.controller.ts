import { randomUUID } from 'node:crypto';
import { Body, Controller, Get, Logger, Param, ParseUUIDPipe, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiBody, ApiBearerAuth, ApiForbiddenResponse, ApiCreatedResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiProduces, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { AssistConversationDTO, AssistMessageDTO, PermissionENUM, StartAssistMessageDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { AssistService } from '../services/assist.service.js';
import { createSseSink } from '../services/assist-stream.service.js';
import { ASSIST_STREAM_THROTTLE } from './assist-throttle.const.js';

// Codes that are already part of the public Assist protocol and are safe to
// forward to the browser verbatim. Everything else is mapped to 'dispatch_error'
// so raw internal exception codes never leak to the client.
const CLIENT_SAFE_CODES = new Set(['assist_disabled', 'assist_platform_not_configured', 'assist_org_not_configured', 'autonomy_cap_reached', 'budget_exceeded', 'rate_limited', 'tool_permission_denied', 'dispatch_error']);

@ApiTags('Assist')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Authenticated but lacks FLOW_READ in this org.' })
@ApiNotFoundResponse({ description: 'Organization not found, or not visible to this user.' })
@Controller('organizations/:orgId/assist')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class OrgAssistController {
  private readonly logger = new Logger(OrgAssistController.name);

  constructor(private readonly assist: AssistService) {}

  @Get('conversation')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({
    summary: 'Load the active org-level Assist conversation.',
    description:
      'Returns the active (non-archived) org-level conversation with all messages in createdAt-ascending order. Auto-creates an empty conversation on first call so the client can render an empty state. Requires FLOW_READ in the route org. Org-scoped by `orgId`.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Organization id.' })
  @ApiOkResponse({ type: AssistConversationDTO, description: 'Active org-level conversation with all messages.' })
  async conversation(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser) {
    return this.assist.loadOrgConversation(orgId, user.sub);
  }

  @Post('greet')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({
    summary: 'Idempotent proactive greeting on the org-level Assist conversation.',
    description:
      'Emits the proactive greeting on the active org-level conversation if no assistant message has been written yet. Returns 409 if the conversation already has any assistant message (preventing accidental re-greeting). Requires FLOW_READ in the route org. Org-scoped by `orgId`.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Organization id.' })
  @ApiCreatedResponse({ type: AssistMessageDTO, description: 'The freshly created assistant greeting message.' })
  async greet(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser) {
    return this.assist.greetOrg(orgId, user.sub);
  }

  @Post('reset')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({
    summary: 'Reset (archive + recreate) the org-level Assist conversation.',
    description: 'Archives the current active org-level conversation and creates a fresh empty one. Re-enables the proactive greeting. Old messages are retained for audit but no longer surface in GET conversation. Requires FLOW_READ in the route org.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Organization id.' })
  @ApiCreatedResponse({ type: AssistConversationDTO, description: 'Newly created empty org-level conversation.' })
  async reset(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser) {
    return this.assist.resetOrg(orgId, user.sub);
  }

  @Post('messages')
  @Throttle(ASSIST_STREAM_THROTTLE)
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({
    summary: 'Send a user turn to the org-level Assist (SSE stream).',
    description: [
      'Append a user turn to the active org-level conversation and stream the assistant response over Server-Sent Events.',
      '',
      'Each SSE frame is an `AssistStreamEvent` JSON object emitted as `data: <json>\\n\\n`. The `type` field discriminates the variant. Requires FLOW_READ in the route org. Org-scoped by `orgId`.',
    ].join('\n'),
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Organization id.' })
  @ApiBody({ type: StartAssistMessageDTO })
  @ApiProduces('text/event-stream')
  @ApiOkResponse({
    description: 'SSE stream of AssistStreamEvent frames. Connection stays open until a `done` or `error` event is sent.',
    content: {
      'text/event-stream': {
        schema: { type: 'string', example: 'data: {"type":"text-delta","messageId":"...","delta":"Hello"}\n\n' },
      },
    },
  })
  @ApiBadRequestResponse({ description: 'Body validation failed (e.g., neither or both of text/formSubmission supplied).' })
  async messages(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() body: StartAssistMessageDTO, @CurrentUser() user: RequestUser, @Req() req: Request, @Res() res: Response): Promise<void> {
    const turnId = randomUUID().replaceAll('-', '').slice(0, 8);
    this.logger.log(`[${turnId}] messages: start orgId=${orgId} user=${user.sub} kind=${body.text ? 'text' : body.formSubmission ? 'formSubmission' : 'unknown'}`);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    const sink = createSseSink(res);
    req.on('close', () => sink.close());
    try {
      await this.assist.sendOrgUserMessage(orgId, user.sub, body, sink);
      this.logger.log(`[${turnId}] messages: end ok`);
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      const response = (e as { response?: { code?: string; errors?: unknown; message?: unknown } })?.response;
      const rawCode = response?.code ?? (e as { code?: string })?.code ?? 'dispatch_error';
      const responseErrors = response?.errors;
      if (responseErrors !== undefined) {
        this.logger.error(`[${turnId}] messages: dispatch_error code=${rawCode} msg=${err.message} errors=${JSON.stringify(responseErrors)}`, err.stack);
      } else {
        this.logger.error(`[${turnId}] messages: dispatch_error code=${rawCode} msg=${err.message}`, err.stack);
      }
      const clientCode = CLIENT_SAFE_CODES.has(rawCode) ? rawCode : 'dispatch_error';
      const clientMessage = 'An error occurred. Please try again.';
      sink.emit({
        type: 'error',
        messageId: '',
        code: clientCode,
        message: clientMessage,
      });
      sink.close();
    }
  }
}
