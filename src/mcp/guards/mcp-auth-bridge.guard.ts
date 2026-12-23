import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { RequestUser } from '../../auth/decorators/user.decorator.js';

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
  impersonation?: object | null;
  header?: (name: string) => string | undefined;
  headers?: Record<string, string | string[] | undefined>;
}

/**
 * Runs AFTER AuthGuard('jwt'). Copies the validated RequestUser into req.auth
 * (the MCP SDK's AuthInfo contract) so the SDK can surface it via
 * MessageExtraInfo.authInfo if needed. The dispatcher reads req.user directly,
 * but req.auth must be set for SDK conformance.
 *
 * The route is @Public() for the global guards, so what they refuse to a known user is refused here:
 * a temporary password that has to be changed first (svc-065-04), and impersonation. The rights of
 * the tools are those of the token, which during impersonation is the administrator's, not the target's.
 */
@Injectable()
export class McpAuthBridgeGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<ReqWithUser>();
    if (!req.user) return false;
    if (req.user.mustChangePassword === true) {
      throw new ForbiddenException({ code: 'PASSWORD_CHANGE_REQUIRED', message: 'You must change your temporary password before using the API.' });
    }
    if (req.impersonation) {
      throw new ForbiddenException({ code: 'IMPERSONATION_NOT_ALLOWED', message: 'MCP tools cannot be used during impersonation. End impersonation to act as yourself.' });
    }

    const rawHeader = req.header?.('authorization') ?? (req.headers?.['authorization'] as string | undefined) ?? '';
    const token = rawHeader.replace(/^Bearer\s+/i, '');

    const scopes: string[] = (req.user.userPermissions ?? []).flatMap((entry) => entry.permissions ?? []);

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
