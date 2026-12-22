import { randomUUID } from 'node:crypto';
import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Logger, Param, ParseUUIDPipe, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiBody, ApiBearerAuth, ApiForbiddenResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiProduces, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import type { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { AssistConversationDTO, ListOrgAssistConversationsResponseDTO, PermissionENUM, StartAssistMessageDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { ASSIST_STREAM_STALLED_CODE, AssistService } from '../services/assist.service.js';
import { TURN_IN_PROGRESS_CODE, TURN_IN_PROGRESS_MESSAGE } from '../services/assist-turn-lock.service.js';
import { createSseSink } from '../services/assist-stream.service.js';
import { ASSIST_STREAM_THROTTLE } from './assist-throttle.const.js';

// Codes that are already part of the public Assist protocol and are safe to
// forward to the browser verbatim. Everything else is mapped to 'dispatch_error'
// so raw internal exception codes never leak to the client.
const CLIENT_SAFE_CODES = new Set([
  'assist_disabled',
  'assist_platform_not_configured',
  'assist_org_not_configured',
  'autonomy_cap_reached',
  'budget_exceeded',
  'rate_limited',
  'tool_permission_denied',
  'already_answered',
  TURN_IN_PROGRESS_CODE,
  'dispatch_error',
  ASSIST_STREAM_STALLED_CODE,
]);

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

  @Get('conversations')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({
    summary: "List the caller's org-level Assist conversations (history pane).",
    description: 'Owner-scoped (each user sees only their own ORG conversations), newest-activity first, keyset-paginated via an opaque cursor. Soft-deleted and legacy-archived rows are excluded. Org-scoped by `orgId`.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Organization id.' })
  @ApiOkResponse({ type: ListOrgAssistConversationsResponseDTO })
  async listConversations(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Query('cursor') cursor?: string, @Query('limit') limit?: string) {
    const parsed = limit === undefined ? undefined : Number.parseInt(limit, 10);
    return this.assist.listOrgConversations(orgId, user.sub, cursor, Number.isFinite(parsed) ? parsed : undefined);
  }

  @Get('conversations/:conversationId')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({
    summary: 'Load one org-level Assist conversation with its full transcript.',
    description: 'Owner-scoped: 404 when the conversation does not exist, belongs to another user, or was deleted. Org-scoped by `orgId`.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'conversationId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: AssistConversationDTO })
  async conversationById(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('conversationId', ParseUUIDPipe) conversationId: string, @CurrentUser() user: RequestUser) {
    return this.assist.getOrgConversationById(orgId, user.sub, conversationId);
  }

  @Delete('conversations/:conversationId')
  @HttpCode(204)
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({
    summary: 'Soft-delete an org-level Assist conversation.',
    description: 'Sets deletedAt; the row never surfaces again but is retained for cost/audit. Owner-scoped: 404 for foreign/missing/already-deleted rows.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'conversationId', type: String, format: 'uuid' })
  async deleteConversation(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('conversationId', ParseUUIDPipe) conversationId: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.assist.deleteOrgConversation(orgId, user.sub, conversationId);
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
      '',
      "Body may carry `conversationId` to append to an existing conversation; absent → a new conversation is lazily created (its id arrives in the first `conversation-meta` frame). A `conversationId` that is not the caller's own, non-deleted ORG conversation returns 404 before the stream opens; a `formSubmission` without `conversationId` returns 400 (it can only resume an existing conversation, never create one).",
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
  @ApiBadRequestResponse({ description: 'Body validation failed (e.g., neither or both of text/formSubmission supplied, or formSubmission supplied without conversationId).' })
  @ApiNotFoundResponse({ description: "conversationId does not resolve to one of the caller's own, non-deleted ORG conversations." })
  async messages(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() body: StartAssistMessageDTO, @CurrentUser() user: RequestUser, @Res() res: Response): Promise<void> {
    const turnId = randomUUID().replaceAll('-', '').slice(0, 8);
    this.logger.log(`[${turnId}] messages: start orgId=${orgId} user=${user.sub} kind=${body.text ? 'text' : body.formSubmission ? 'formSubmission' : 'unknown'}`);
    // Validate BEFORE any SSE header is sent: once res.flushHeaders() commits
    // the response, a thrown exception can only surface as an in-stream
    // `error` frame (still 2xx) — never a real HTTP status. A formSubmission
    // never lazily creates a conversation (it always resumes one), and a
    // conversationId that doesn't resolve to the caller's own conversation
    // must 404 here so the web client's onopen-4xx handling actually fires.
    if (body.formSubmission && !body.conversationId) {
      throw new BadRequestException('formSubmission requires conversationId.');
    }
    if (body.conversationId) {
      await this.assist.assertOrgConversationSendable(orgId, user.sub, body.conversationId);
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    // The client went away before the turn began.
    if (res.destroyed) return;
    const sink = createSseSink(res);
    // On the response: the request emits its 'close' as soon as its body is read, before this handler runs.
    res.on('close', () => sink.close());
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
      const clientMessage = rawCode === TURN_IN_PROGRESS_CODE ? TURN_IN_PROGRESS_MESSAGE : 'An error occurred. Please try again.';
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
