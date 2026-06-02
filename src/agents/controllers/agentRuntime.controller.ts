// svc/src/agents/controllers/agentRuntime.controller.ts
import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { AgentClaimStartDto, RunTerminalDto } from '@kineticflux/shared-dto';
import { AgentBearerGuard } from '../guards/agentBearer.guard.js';
import type { RequestWithAgent } from '../guards/agentBearer.guard.js';
import { AgentRuntimeService } from '../services/agentRuntime.service.js';
import { Public } from '../../auth/decorators/public.decorator.js';

@Controller('agent/runs')
@UseGuards(AgentBearerGuard)
@ApiTags('agent-runtime')
@ApiBearerAuth()
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
export class AgentRuntimeController {
  constructor(private readonly runtime: AgentRuntimeService) {}

  @Get(':flowRunId/snapshot')
  @ApiOperation({ summary: 'Get run snapshot for execution' })
  snapshot(@Param('flowRunId', ParseUUIDPipe) id: string, @Req() req: RequestWithAgent) {
    return this.runtime.getSnapshot(id, req.agent);
  }

  @Post(':flowRunId/start')
  @HttpCode(204)
  @ApiOperation({ summary: 'Claim and start a run' })
  start(@Param('flowRunId', ParseUUIDPipe) id: string, @Body() body: AgentClaimStartDto, @Req() req: RequestWithAgent) {
    return this.runtime.claimStart(id, req.agent, body);
  }

  @Post(':flowRunId/heartbeat')
  @HttpCode(204)
  @ApiOperation({ summary: 'Heartbeat for an in-progress run' })
  heartbeat(@Param('flowRunId', ParseUUIDPipe) id: string, @Req() req: RequestWithAgent) {
    return this.runtime.heartbeat(id, req.agent);
  }

  @Post(':flowRunId/terminal')
  @HttpCode(204)
  @ApiOperation({ summary: 'Report terminal status for a run' })
  terminal(@Param('flowRunId', ParseUUIDPipe) id: string, @Body() dto: RunTerminalDto, @Req() req: RequestWithAgent) {
    return this.runtime.applyTerminal(id, req.agent, dto);
  }

  @Get(':flowRunId/budget-check')
  @ApiOperation({ summary: 'Balance-only budget verdict for a run (on-prem agent)' })
  budgetCheck(@Param('flowRunId', ParseUUIDPipe) id: string, @Req() req: RequestWithAgent) {
    return this.runtime.budgetCheck(id, req.agent);
  }
}
