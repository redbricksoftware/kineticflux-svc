import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { RequestUser } from '../../auth/decorators/user.decorator';

interface AuthInfo {
  token: string;
  clientId: string;
  scopes: string[];
  expiresAt?: number;
  extra?: Record<string, unknown>;
}

interface ReqWithUser {
  user?: RequestUser;
  auth?: AuthInfo;
  header?: (name: string) => string | undefined;
  headers?: Record<string, string | string[] | undefined>;
}

/**
 * Runs AFTER AuthGuard('jwt'). Copies the validated RequestUser into req.auth
 * (the MCP SDK's AuthInfo contract) so the SDK can surface it via
 * MessageExtraInfo.authInfo if needed. The dispatcher reads req.user directly,
 * but req.auth must be set for SDK conformance.
 */
@Injectable()
export class McpAuthBridgeGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<ReqWithUser>();
    if (!req.user) return false;

    const rawHeader = req.header?.('authorization') ?? (req.headers?.['authorization'] as string | undefined) ?? '';
    const token = rawHeader.replace(/^Bearer\s+/i, '');

    const scopes: string[] = (req.user.userPermissions ?? []).flatMap((entry) => entry.permissions ?? []) as string[];

    req.auth = {
      token,
      clientId: req.user.sub,
      scopes,
      expiresAt: req.user.exp,
      extra: { user: req.user },
    };
    return true;
  }
}
