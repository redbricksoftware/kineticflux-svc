// svc/src/agents/controllers/agentRegister.controller.ts
import { Body, Controller, Post, Req } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiCreatedResponse } from '@nestjs/swagger';
import { AgentRegisterRequestDto, AgentRegisterResponseDto } from '@kineticflux/shared-dto';
import { AgentsService } from '../services/agents.service';

@Controller('agent')
@ApiTags('agent-runtime')
export class AgentRegisterController {
  constructor(private readonly agents: AgentsService) {}

  @Post('register')
  @ApiOperation({ summary: 'Register an on-prem agent using a one-time token' })
  @ApiCreatedResponse({ type: AgentRegisterResponseDto })
  register(@Body() dto: AgentRegisterRequestDto, @Req() req: any): Promise<AgentRegisterResponseDto> {
    return this.agents.register(dto, req.ip ?? req.socket?.remoteAddress ?? '');
  }
}
