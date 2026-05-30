// svc/src/agents/controllers/agentRegister.controller.ts
import { Body, Controller, Post, Req } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiCreatedResponse } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { AgentRegisterRequestDto, AgentRegisterResponseDto } from '@kineticflux/shared-dto';
import { AgentsService } from '../services/agents.service.js';
import { Public } from '../../auth/decorators/public.decorator.js';

@Controller('agent')
@ApiTags('agent-runtime')
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
export class AgentRegisterController {
  constructor(private readonly agents: AgentsService) {}

  // Registration consumes a one-time token. Cap per-IP attempts so a leaked or
  // guessed token can't be brute-forced and so the endpoint can't be used to
  // hammer the argon2-hashing path. 5 attempts/min is far above any legitimate
  // agent boot loop.
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  @Post('register')
  @ApiOperation({ summary: 'Register an on-prem agent using a one-time token' })
  @ApiCreatedResponse({ type: AgentRegisterResponseDto })
  register(@Body() dto: AgentRegisterRequestDto, @Req() req: Request): Promise<AgentRegisterResponseDto> {
    return this.agents.register(dto, req.ip ?? req.socket?.remoteAddress ?? '');
  }
}
