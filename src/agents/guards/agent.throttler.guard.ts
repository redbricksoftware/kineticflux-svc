import { ExecutionContext, Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { ThrottlerLimitDetail } from '@nestjs/throttler';
import type { Response } from 'express';
import type { RequestWithAgent } from './agentBearer.guard.js';

/** Only this guard reads limits of this name, see PerUserVendorThrottlerGuard. */
export const AGENT_THROTTLER_NAME = 'agent';
/** For heartbeats, logs, credentials and results of all runs that an agent has at once. */
const AGENT_LIMIT = 1_200;

/**
 * How much one agent may ask per minute (svc-001-04). By its id, so agents behind
 * one address do not use up each other's share. After AgentBearerGuard.
 */
@Injectable()
export class AgentThrottlerGuard extends ThrottlerGuard {
  async onModuleInit(): Promise<void> {
    await super.onModuleInit();
    this.throttlers = [{ name: AGENT_THROTTLER_NAME, ttl: 60_000, limit: AGENT_LIMIT }];
  }

  protected getTracker(req: Record<string, unknown>): Promise<string> {
    return Promise.resolve(`agent:${(req as unknown as RequestWithAgent).agent.agentId}`);
  }

  /** The library calls the header of a named limit `Retry-After-agent`, which no client looks for. */
  protected throwThrottlingException(context: ExecutionContext, detail: ThrottlerLimitDetail): Promise<void> {
    context.switchToHttp().getResponse<Response>().header('Retry-After', String(detail.timeToBlockExpire));
    return super.throwThrottlingException(context, detail);
  }
}
