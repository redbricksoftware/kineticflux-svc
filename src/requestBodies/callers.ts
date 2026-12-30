import { Logger, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import { InternalToken } from '../artifacts/guards/internalToken.js';
import { isBelow } from './bodyRoutes.js';

/** Who sends a request, as far as its token says, before its body is read. */
export interface Caller {
  /** 'machine': a runner or an agent. */
  kind: 'machine' | 'user';
  id: string;
  /** For our own workers, which share one token. */
  isUnlimited?: boolean;
}

export interface TokenChecks {
  accessTokenSecret: string;
  /** Throws for one that is not valid. */
  mcpSubject(token: string): Promise<string>;
  /** Throws UnauthorizedException for one that is not valid. */
  agentId(token: string, sourceIp: string): Promise<string>;
}

const MCP_SERVER_PATH = /^\/organizations\/[^/]+\/mcp\/[^/]+$/;

/**
 * Decides only how much a request may send and with whom it shares the room for it. The guards of the route still
 * decide whether it is allowed; they also know of users who are gone and of sessions that were ended.
 */
export class Callers {
  private readonly jwt = new JwtService({});
  private readonly internalTokens = (['SVC_INTERNAL_TOKEN', 'SSE_GATEWAY_INTERNAL_TOKEN'] as const).map((name) => new InternalToken(name, new Logger(Callers.name)));

  constructor(private readonly checks: TokenChecks) {}

  async of(req: Request, normalizedPath: string): Promise<Caller | null> {
    const token = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? '')?.[1];
    if (!token) return null;
    if (isBelow(normalizedPath, '/internal')) return this.internalTokens.some((known) => known.match(token)) ? { kind: 'machine', id: 'internal', isUnlimited: true } : null;
    if (isBelow(normalizedPath, '/agent')) return this.agent(token, req.ip ?? '');
    try {
      const { sub } = this.jwt.verify<{ sub: string }>(token, { secret: this.checks.accessTokenSecret, algorithms: ['HS256'] });
      return { kind: 'user', id: sub };
    } catch {
      // Not of a session, or no longer valid.
    }
    if (!MCP_SERVER_PATH.test(normalizedPath)) return null;
    return this.checks.mcpSubject(token).then(
      (id): Caller => ({ kind: 'user', id }),
      () => null,
    );
  }

  private async agent(token: string, sourceIp: string): Promise<Caller | null> {
    try {
      return { kind: 'machine', id: await this.checks.agentId(token, sourceIp) };
    } catch (err) {
      if (err instanceof UnauthorizedException) return null;
      throw err;
    }
  }
}
