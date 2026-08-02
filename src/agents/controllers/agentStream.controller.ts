// svc/src/agents/controllers/agentStream.controller.ts
import { Controller, Get, Logger, Req, Res } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Agent } from '@kineticflux/shared-dto';
import type { Request, Response } from 'express';
import { AgentAuthService } from '../services/agentAuth.service.js';
import type { AgentContext } from '../services/agentAuth.service.js';
import { AgentDispatcherService } from '../services/agentDispatcher.service.js';
import { Public } from '../../auth/decorators/public.decorator.js';

@Controller('agent')
@ApiTags('agent-runtime')
@ApiBearerAuth()
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
export class AgentStreamController {
  private readonly logger = new Logger(AgentStreamController.name);

  constructor(
    private readonly auth: AgentAuthService,
    private readonly dispatcher: AgentDispatcherService,
    @InjectRepository(Agent) private readonly agents: Repository<Agent>,
  ) {}

  @Get('stream')
  @ApiOperation({ summary: 'SSE stream for agent dispatch events' })
  // svc-01-F3: throttle the SSE connect path so a single token cannot open
  // connections at an unbounded rate. The global ThrottlerGuard is bypassed by
  // @Public() above; add an explicit limit here. Per-org cap is enforced inside
  // AgentDispatcherService.registerConnection.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async stream(@Req() req: Request, @Res() res: Response) {
    // Manual auth — extract bearer token
    const header = req.headers.authorization ?? '';
    const m = /^Bearer\s+(.+)$/.exec(header);
    if (!m) {
      res.status(401).json({ message: 'missing bearer' });
      return;
    }
    const token = m[1].trim();
    const sourceIp = req.ip ?? req.socket?.remoteAddress ?? '';

    let agentCtx: AgentContext;
    try {
      agentCtx = await this.auth.verifyBearer(token, sourceIp);
    } catch {
      res.status(401).json({ message: 'invalid bearer' });
      return;
    }

    // Set SSE headers
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();

    // Write connected event
    res.write(`event: connected\ndata: ${JSON.stringify({ agentId: agentCtx.agentId })}\n\n`);

    // Register with dispatcher — pass organizationId for per-org cap (svc-01-F3).
    // registerConnection returns false and ends res when the org cap is hit.
    const registered = await this.dispatcher.registerConnection(agentCtx.agentId, agentCtx.organizationId, agentCtx.runsMaxConcurrent, res);
    if (!registered) return; // res already ended by dispatcher

    // 30s keepalive ping
    const pingTimer = setInterval(() => {
      try {
        res.write(': ping\n\n');
        // ADR B3: piggyback the cluster-wide slot refresh on the keepalive so a
        // live agent stream never ages out of the accounting ZSET. Same tick,
        // no extra timer; touchConnection is fire-and-forget internally.
        this.dispatcher.touchConnection(agentCtx.agentId);
      } catch {
        clearInterval(pingTimer);
      }
    }, 30_000);

    // Cleanup on disconnect. The 'close' handler must return void, so the
    // best-effort DB write is fired-and-forgotten with its own catch.
    //
    // H45: pass `res` as `expectedRes` so the dispatcher performs a
    // compare-and-delete.  If the agent reconnected between this close event
    // and the map write, the new connection entry is left intact.
    //
    // SVC-BUG-005: dispatcher registration + this close handler are wired up
    // BEFORE the connect-metadata write below, so a DB blip there can never
    // leave the SSE socket un-registered / un-cleaned-up.
    req.on('close', () => {
      clearInterval(pingTimer);
      this.dispatcher.unregisterConnection(agentCtx.agentId, res);
      this.agents.update({ agentId: agentCtx.agentId, organizationId: agentCtx.organizationId }, { lastDisconnectedAt: new Date() }).catch(() => {
        // best-effort
      });
      this.logger.log(`Agent ${agentCtx.agentId} disconnected`);
    });

    // Update agent connection metadata — scope by organizationId so a
    // mismatched agentId in another org can never overwrite connection state.
    // SVC-BUG-005: best-effort / `.catch()`-guarded, matching the sibling
    // disconnect write above. This used to be an unguarded `await` that ran
    // BEFORE dispatcher registration and the close handler; a rejection here
    // (DB blip, or an invalid `inet` value — SVC-BUG-006/007-agent) propagated
    // out of the handler and left the agent holding an open SSE socket svc
    // never registered with the dispatcher and never attached a close handler
    // to — no dispatches, no cleanup. Now it can never block those.
    this.agents.update({ agentId: agentCtx.agentId, organizationId: agentCtx.organizationId }, { lastConnectedAt: new Date(), lastConnectedFromIp: sourceIp }).catch((err) => {
      this.logger.warn(`Failed to record connect metadata for agent ${agentCtx.agentId}: ${(err as Error).message}`);
    });

    this.logger.log(`Agent ${agentCtx.agentId} connected from ${sourceIp}`);
  }
}
