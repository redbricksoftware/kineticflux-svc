import { ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import type { Response } from 'express';

/**
 * Extends the standard JWT AuthGuard to emit `WWW-Authenticate: Bearer` on
 * 401 responses, per the MCP / OAuth Bearer Token spec (RFC 6750 §3) and the
 * MCP server design spec §6/§9. NestJS's default passport-jwt path returns
 * 401 with no challenge header, which the e2e test surfaced.
 *
 * Used exclusively by McpController. The base AuthGuard('jwt') remains
 * untouched for other modules.
 */
@Injectable()
export class McpJwtAuthGuard extends AuthGuard('jwt') {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handleRequest<TUser = any>(err: unknown, user: TUser | false, _info: unknown, context: ExecutionContext): TUser {
    if (err || !user) {
      const res = context.switchToHttp().getResponse<Response>();
      res.setHeader('WWW-Authenticate', 'Bearer');
      throw err instanceof Error ? err : new UnauthorizedException();
    }
    return user;
  }
}
