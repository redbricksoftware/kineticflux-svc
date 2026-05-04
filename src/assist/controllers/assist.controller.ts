import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { PermissionENUM, StartAssistMessageDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator';
import { AssistService } from '../services/assist.service';
import { createSseSink } from '../services/assist-stream.service';

@ApiTags('Assist')
@Controller('organizations/:orgId/flows/:flowId/assist')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class AssistController {
  constructor(private readonly assist: AssistService) {}

  @Post('greet')
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @ApiOperation({
    summary:
      'Idempotent proactive greeting. 409 if active conversation already has any assistant message.',
  })
  async greet(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @CurrentUser() user: RequestUser,
  ) {
    return this.assist.greet(orgId, flowId, user.sub);
  }

  @Get('conversation')
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @ApiOperation({
    summary:
      'Load active (non-archived) conversation with all messages. Auto-creates on first call.',
  })
  async conversation(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @CurrentUser() user: RequestUser,
  ) {
    return this.assist.loadConversation(orgId, flowId, user.sub);
  }

  @Post('reset')
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @ApiOperation({
    summary: 'Archive active conversation; create a fresh empty one. Re-enables greet.',
  })
  async reset(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @CurrentUser() user: RequestUser,
  ) {
    return this.assist.reset(orgId, flowId, user.sub);
  }

  @Post('messages')
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @ApiOperation({
    summary:
      'Send a user turn. Streams text-delta / tool-call / tool-result / form-prompt / usage / done events via SSE.',
  })
  async messages(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Body() body: StartAssistMessageDTO,
    @CurrentUser() user: RequestUser,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    const sink = createSseSink(res);
    req.on('close', () => sink.close());
    try {
      await this.assist.sendUserMessage(orgId, flowId, user.sub, body, sink);
    } catch (e) {
      // messageId is '' here per the AssistStreamEvent convention documented in
      // shared-dto/src/assist/assist-stream-event.dto.ts: catch-all errors that
      // fire before any assistant message is allocated use an empty string.
      sink.emit({
        type: 'error',
        messageId: '',
        code: 'dispatch_error',
        message: (e as Error).message,
      });
      sink.close();
    }
  }
}
