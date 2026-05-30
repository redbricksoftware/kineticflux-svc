// svc/src/agents/guards/agentBearer.guard.ts
import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { AgentAuthService } from '../services/agentAuth.service.js';
import type { AgentContext } from '../services/agentAuth.service.js';

/**
 * Express request augmented by AgentBearerGuard with the verified agent
 * context. Controllers behind the guard read `req.agent`.
 */
export interface RequestWithAgent extends Request {
  agent: AgentContext;
}

@Injectable()
export class AgentBearerGuard implements CanActivate {
  constructor(private readonly auth: AgentAuthService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<RequestWithAgent>();
    const header: string = req.headers.authorization ?? '';
    const m = /^Bearer\s+(.+)$/.exec(header);
    if (!m) throw new UnauthorizedException('missing bearer');
    const token = m[1].trim();
    const sourceIp = req.ip ?? req.socket?.remoteAddress ?? '';
    req.agent = await this.auth.verifyBearer(token, sourceIp);
    return true;
  }
}
