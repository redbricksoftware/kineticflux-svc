import { Body, Controller, NotFoundException, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto/runs/flowRun.entity';
import { Flow } from '@kineticflux/shared-dto/runs/flow.entity';
import { Conversation } from '@kineticflux/shared-dto/conversations/conversation.entity';
import { ConversationAppendRequestDTO, ConversationSummaryRequestDTO, ConversationWindowRequestDTO } from '@kineticflux/shared-dto/conversations/internal-conversation.dto';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard.js';
import { Public } from '../../auth/decorators/public.decorator.js';
import { ConversationService } from '../services/conversation.service.js';

/**
 * Internal-only endpoints for runner → svc conversation memory access.
 *
 * Mounted at /internal/conversations (NOT under /organizations/:orgId/).
 * Auth: InternalRunnerGuard (bearer token from SVC_INTERNAL_TOKEN env var).
 *
 * SECURITY: organizationId is NEVER taken from the request body.
 * It is resolved server-side from a trusted row lookup:
 *   - append  → FlowRun.organizationId  (via flowRunId)
 *   - window  → Flow.organizationId     (via flowId)
 *   - summary → Conversation.organizationId (via conversationId)
 */
@ApiTags('conversations-internal')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Invalid or missing SVC_INTERNAL_TOKEN bearer.' })
@UseGuards(InternalRunnerGuard)
@Controller('internal/conversations')
// Own auth (controller-scoped guard) — exempt from the global auth pipeline.
@Public()
export class ConversationInternalController {
  constructor(
    private readonly conversations: ConversationService,
    @InjectRepository(FlowRun, 'read') private readonly runsRead: Repository<FlowRun>,
    @InjectRepository(Flow, 'read') private readonly flowsRead: Repository<Flow>,
    @InjectRepository(Conversation, 'read') private readonly convoRead: Repository<Conversation>,
  ) {}

  // ── Private org-resolution helpers ──────────────────────────────────────────

  private async orgFromRun(flowRunId: string): Promise<string> {
    const run = await this.runsRead.findOne({
      where: { flowRunId },
      select: { flowRunId: true, organizationId: true },
    });
    if (!run) throw new NotFoundException('run_not_found');
    return run.organizationId;
  }

  private async orgFromFlow(flowId: string): Promise<string> {
    const flow = await this.flowsRead.findOne({
      where: { flowId },
      select: { flowId: true, organizationId: true },
    });
    if (!flow) throw new NotFoundException('flow_not_found');
    return flow.organizationId;
  }

  private async orgFromConversation(conversationId: string): Promise<string> {
    const convo = await this.convoRead.findOne({
      where: { conversationId },
      select: { conversationId: true, organizationId: true },
    });
    if (!convo) throw new NotFoundException('conversation_not_found');
    return convo.organizationId;
  }

  // ── Endpoints ────────────────────────────────────────────────────────────────

  @ApiOperation({
    summary: 'Load conversation window (runner only)',
    description: 'Returns the recent message window and rolling summary for a (flowId, sessionId) conversation. ' + 'organizationId is resolved server-side from the Flow row — never trusted from the body.',
  })
  @Post('window')
  async window(@Body() body: ConversationWindowRequestDTO) {
    return this.conversations.loadWindow({
      organizationId: await this.orgFromFlow(body.flowId),
      sessionId: body.sessionId,
      flowId: body.flowId,
      n: body.n,
      order: body.order,
    });
  }

  @ApiOperation({
    summary: 'Append messages to a conversation (runner only)',
    description: 'Upserts the conversation row and appends the supplied messages in a single transaction. ' + 'organizationId is resolved server-side from the FlowRun row — never trusted from the body.',
  })
  @Post('append')
  async append(@Body() body: ConversationAppendRequestDTO) {
    const organizationId = await this.orgFromRun(body.flowRunId);
    return this.conversations.append({ organizationId, ...body });
  }

  @ApiOperation({
    summary: 'Persist a rolling summary (runner only)',
    description: 'Updates the conversation summary and high-water-mark seq. ' + 'organizationId is resolved server-side from the Conversation row — never trusted from the body.',
  })
  @Post('summary')
  async summary(@Body() body: ConversationSummaryRequestDTO) {
    const organizationId = await this.orgFromConversation(body.conversationId);
    await this.conversations.saveSummary({ organizationId, ...body });
    return { ok: true };
  }
}
