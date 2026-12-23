import { BadRequestException, type CallHandler, type ExecutionContext, Injectable, type NestInterceptor } from '@nestjs/common';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { catchError, type Observable, throwError } from 'rxjs';

/**
 * On every answer of the adp-request route: `no` when ADP cannot have received the call,
 * otherwise `maybe`. The runner may repeat a write only after `no`. An answer without it
 * is not from svc, but from a proxy in between, and says nothing. (svc-028-02)
 */
export const ADP_REACHED_HEADER = 'X-KF-Adp-Reached';

const ADP_REQUEST_PATH = /^\/internal\/connector-instances\/[^/]+\/adp-request\/?$/i;

/**
 * Says `no` before anything else looks at the request, so that whatever refuses it (body
 * parser, guard, validation, a database that is away) says so too. The controller changes
 * it to `maybe` once ADP may have the call. (svc-936-01)
 */
export function adpNotReachedMiddleware(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (ADP_REQUEST_PATH.test(req.path)) res.setHeader(ADP_REACHED_HEADER, 'no');
    next();
  };
}

/**
 * With a 400, for the text that the runner shows to a person: ADP does not accept the `credentials`,
 * the connection is `disabled`, or svc does not allow the path or method of the `request`. The body
 * of the answer is not for that, because it can quote what was sent. (runner-031-02)
 */
export const ADP_REFUSED_HEADER = 'X-KF-Adp-Refused';
export type AdpRefusal = 'credentials' | 'disabled' | 'request';

export class AdpRefusedError extends BadRequestException {
  constructor(
    readonly refusal: AdpRefusal,
    message: string,
  ) {
    super(message);
  }
}

/** An interceptor, because it also sees what the validation of the body refuses. */
@Injectable()
export class AdpRefusedInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      catchError((err: unknown) => {
        const refusal = err instanceof AdpRefusedError ? err.refusal : isInvalidBody(err) ? 'request' : undefined;
        if (refusal) context.switchToHttp().getResponse<Response>().setHeader(ADP_REFUSED_HEADER, refusal);
        return throwError(() => err);
      }),
    );
  }
}

/** Only ValidationPipe answers with a list. */
function isInvalidBody(err: unknown): boolean {
  if (!(err instanceof BadRequestException)) return false;
  const answer = err.getResponse();
  return typeof answer === 'object' && Array.isArray((answer as { message?: unknown }).message);
}
