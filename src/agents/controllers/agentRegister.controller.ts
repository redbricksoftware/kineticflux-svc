// svc/src/agents/controllers/agentRegister.controller.ts
import { BadRequestException, Body, Controller, Headers, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOkResponse, ApiTags, ApiOperation, ApiCreatedResponse } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { AgentEnrolRequestDto, AgentEnrolResponseDto, AgentRegisterRequestDto, AgentRegisterResponseDto } from '@kineticflux/shared-dto';
import { AGENT_KEY_PATTERN, AGENT_PUBLIC_KEY_HEADER } from '@kineticflux/shared-dto/agents/agentSecrets';
import { isUsableAgentKey } from '../agentKeys.js';
import { AgentBearerGuard, type RequestWithAgent } from '../guards/agentBearer.guard.js';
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
  @ApiHeader({ name: AGENT_PUBLIC_KEY_HEADER, required: false, description: 'Public half of the Ed25519 key of the agent, base64url. In a header, so that an svc from before it registers the agent all the same.' })
  register(@Body() dto: AgentRegisterRequestDto, @Req() req: Request, @Headers(AGENT_PUBLIC_KEY_HEADER) publicKey?: string): Promise<AgentRegisterResponseDto> {
    if (publicKey !== undefined && !(AGENT_KEY_PATTERN.test(publicKey) && isUsableAgentKey(publicKey))) throw new BadRequestException(`${AGENT_PUBLIC_KEY_HEADER} is not valid`);
    return this.agents.register(dto, req.ip ?? req.socket?.remoteAddress ?? '', publicKey);
  }

  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  @Post('enrol')
  @HttpCode(200)
  @UseGuards(AgentBearerGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Enrol the key of an agent that is registered already, with a one-time code of an administrator' })
  @ApiOkResponse({ type: AgentEnrolResponseDto })
  enrol(@Body() dto: AgentEnrolRequestDto, @Req() req: RequestWithAgent): Promise<AgentEnrolResponseDto> {
    return this.agents.enrol(req.agent, dto);
  }
}
