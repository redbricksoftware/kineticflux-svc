import { randomUUID } from 'node:crypto';
import { Body, Controller, Get, Logger, Param, ParseUUIDPipe, Post, Res, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiBody, ApiConflictResponse, ApiBearerAuth, ApiCreatedResponse, ApiForbiddenResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiProduces, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import type { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { AssistConversationDTO, AssistMessageDTO, PermissionENUM, StartAssistMessageDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { ASSIST_STREAM_STALLED_CODE, AssistService } from '../services/assist.service.js';
import { AssistUndoService } from '../services/assist-undo.service.js';
import { TURN_IN_PROGRESS_CODE, TURN_IN_PROGRESS_MESSAGE } from '../services/assist-turn-lock.service.js';
import { createSseSink } from '../services/assist-stream.service.js';
import { ASSIST_STREAM_THROTTLE } from './assist-throttle.const.js';

// Codes that are already part of the public Assist protocol and are safe to
// forward to the browser verbatim. Everything else is mapped to 'dispatch_error'
// so raw internal exception codes never leak to the client (svc-03-F6 / svc-04-F7).
const CLIENT_SAFE_CODES = new Set([
  'flow_graph_invalid',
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
@ApiForbiddenResponse({ description: 'Authenticated but lacks FLOW_EDIT in this org.' })
@ApiNotFoundResponse({ description: 'Organization or flow not found, or not visible to this user.' })
@Controller('organizations/:orgId/flows/:flowId/assist')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class AssistController {
  private readonly logger = new Logger(AssistController.name);

  constructor(
    private readonly assist: AssistService,
    private readonly assistUndo: AssistUndoService,
  ) {}

  @Post('greet')
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @ApiOperation({
    summary: 'Idempotent proactive greeting from Assist.',
    description:
      'Emits the proactive greeting on the active conversation if no assistant message has been written yet. Returns 409 if the conversation already has any assistant message (preventing accidental re-greeting). Requires FLOW_EDIT in the route org. Org-scoped by `orgId`.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Organization id.' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id whose Assist conversation receives the greeting.' })
  @ApiCreatedResponse({ type: AssistMessageDTO, description: 'The freshly created assistant greeting message.' })
  @ApiConflictResponse({ description: 'Active conversation already contains an assistant message.' })
  async greet(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @CurrentUser() user: RequestUser) {
    return this.assist.greet(orgId, flowId, user.sub);
  }

  @Get('conversation')
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @ApiOperation({
    summary: 'Load the active Assist conversation.',
    description:
      'Returns the active (non-archived) conversation with all messages in createdAt-ascending order. Auto-creates an empty conversation on first call so the client can render an empty state. Requires FLOW_EDIT in the route org. Org-scoped by `orgId`.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Organization id.' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id.' })
  @ApiOkResponse({ type: AssistConversationDTO, description: 'Active conversation with all messages.' })
  async conversation(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @CurrentUser() user: RequestUser) {
    return this.assist.loadConversation(orgId, flowId, user.sub);
  }

  @Post('reset')
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @ApiOperation({
    summary: 'Reset (archive + recreate) the Assist conversation.',
    description: 'Archives the current active conversation and creates a fresh empty one. Re-enables the proactive greeting. Old messages are retained for audit but no longer surface in GET conversation. Requires FLOW_EDIT in the route org.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Organization id.' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id.' })
  @ApiCreatedResponse({ type: AssistConversationDTO, description: 'Newly created empty conversation.' })
  async reset(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @CurrentUser() user: RequestUser) {
    return this.assist.reset(orgId, flowId, user.sub);
  }

  @Get('undo')
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @ApiOperation({
    summary: 'Get undo availability for the last Assist change.',
    description:
      'Returns whether the most recent mutating Assist turn can still be undone (true only while the draft is unchanged since that turn), plus the pre-turn and current graphs so the client can render a diff. Requires FLOW_EDIT. Org-scoped by `orgId`.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid' })
  @ApiOkResponse({ description: 'Undo availability ({ available, messageId?, preGraph?, currentGraph? }).' })
  async getUndo(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string) {
    return this.assistUndo.getAvailability(orgId, flowId);
  }

  @Post('undo')
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @ApiOperation({
    summary: 'Undo the last Assist change.',
    description:
      'Reverts the flow draft to the graph captured before the most recent mutating Assist turn. 409 if there is nothing to undo, or if the draft changed since (manual edit / another turn) — undo never clobbers later changes. Requires FLOW_EDIT. Org-scoped by `orgId`.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid' })
  @ApiOkResponse({ description: 'The reverted flow graph ({ revertedGraph }).' })
  @ApiConflictResponse({ description: 'Nothing to undo, or the flow changed since the last Assist change.' })
  async undo(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @CurrentUser() user: RequestUser) {
    return this.assistUndo.undoLastChange(orgId, flowId, user.sub);
  }

  @Post('messages')
  @Throttle(ASSIST_STREAM_THROTTLE)
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @ApiOperation({
    summary: 'Send a user turn (SSE stream).',
    description: [
      'Append a user turn to the active conversation and stream the assistant response over Server-Sent Events.',
      '',
      'Each SSE frame is an `AssistStreamEvent` JSON object emitted as `data: <json>\\n\\n`. The `type` field discriminates the variant; clients dispatch on it. Variants:',
      '- `text-delta` — incremental assistant text chunks (token-stream).',
      '- `tool-call` — tool invocation (toolName + args).',
      '- `tool-result` — tool result for a prior callId.',
      '- `flow-snapshot` — full in-memory FlowGraph after a successful mutation tool (add_node / add_edge / set_field_value / apply_template).',
      '- `form-prompt` — Assist requests inline form input from the user; client renders the form and posts back via formSubmission.',
      '- `form-submission` — echo of the submitted form values for transcript continuity.',
      '- `usage` — token + cost accounting at end of an assistant turn.',
      "- `error` — terminal error (`messageId` may be `''` for catch-all errors fired before any assistant row was allocated).",
      '- `done` — terminal success marker; stream closes after.',
      '',
      'Body INVARIANT: exactly one of `text` or `formSubmission` must be provided. Both-empty / both-set returns 400.',
      'Requires FLOW_EDIT in the route org. Org-scoped by `orgId`.',
    ].join('\n'),
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Organization id.' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id.' })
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
  async messages(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Body() body: StartAssistMessageDTO, @CurrentUser() user: RequestUser, @Res() res: Response): Promise<void> {
    // svc-03-F8: use a collision-resistant id for log correlation instead of
    // Math.random() (6 base-36 chars → ~2bn combinations, plausible collision
    // under load).  Slice UUID to 8 hex chars for compactness in log lines.
    const turnId = randomUUID().replaceAll('-', '').slice(0, 8);
    this.logger.log(`[${turnId}] messages: start orgId=${orgId} flowId=${flowId} user=${user.sub} kind=${body.text ? 'text' : body.formSubmission ? 'formSubmission' : 'unknown'}`);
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
      await this.assist.sendUserMessage(orgId, flowId, user.sub, body, sink);
      this.logger.log(`[${turnId}] messages: end ok`);
    } catch (e) {
      // messageId is '' here per the AssistStreamEvent convention documented in
      // shared-dto/src/assist/assist-stream-event.dto.ts: catch-all errors that
      // fire before any assistant message is allocated use an empty string.
      const err = e instanceof Error ? e : new Error(String(e));
      const response = (e as { response?: { code?: string; errors?: unknown; message?: unknown } })?.response;
      const rawCode = response?.code ?? (e as { code?: string })?.code ?? 'dispatch_error';
      // UnprocessableEntityException from FlowGraphValidator attaches the
      // structured error list at response.errors. Surface it explicitly so
      // dispatch failures aren't reduced to a bare "Flow graph invalid".
      const responseErrors = response?.errors;
      if (responseErrors !== undefined) {
        this.logger.error(`[${turnId}] messages: dispatch_error code=${rawCode} msg=${err.message} errors=${JSON.stringify(responseErrors)}`, err.stack);
      } else {
        this.logger.error(`[${turnId}] messages: dispatch_error code=${rawCode} msg=${err.message}`, err.stack);
      }
      // svc-03-F6 / svc-04-F7: map errors to a stable allowlist of client-safe
      // codes and generic messages. Raw exception text (including upstream provider
      // messages and internal detail) stays in the server log only.
      const clientCode = CLIENT_SAFE_CODES.has(rawCode) ? rawCode : 'dispatch_error';
      // Only surface a structured error list when the code is known-safe (graph
      // validation errors contain user-visible field names, which are benign).
      const clientMessage = rawCode === TURN_IN_PROGRESS_CODE ? TURN_IN_PROGRESS_MESSAGE : rawCode === 'flow_graph_invalid' && responseErrors !== undefined ? 'Flow graph invalid: see errors.' : 'An error occurred. Please try again.';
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
